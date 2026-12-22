import { afterEach, beforeEach, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PermissionAuditPlugin } from "../opencode/plugins/permission-audit";
import { PermissionAuditRpc } from "../opencode/plugins/permission-audit/rpc";

let temporaryDirectory: string;
let logDirectory: string;
let previousStateHome: string | undefined;
let cleanup: (() => Promise<void>) | undefined;

beforeEach(async () => {
  temporaryDirectory = await mkdtemp(join(tmpdir(), "permission-audit-"));
  logDirectory = join(temporaryDirectory, "opencode", "permission-audit");
  previousStateHome = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = temporaryDirectory;
});

afterEach(async () => {
  try {
    await cleanup?.();
  } finally {
    cleanup = undefined;
    setSystemTime();
    if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previousStateHome;
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

async function setup(failRpc?: "register" | "emit") {
  type Pending = { event: unknown; done: () => void };
  let send: (pending?: Pending) => void;
  let signal: AbortSignal;
  let types: string[] = [];
  const notifications: Array<{ name: string; data: { message: string } }> = [];
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const dispose = await PermissionAuditPlugin.setup({
    location: {
      directory: join(temporaryDirectory, "nested"),
      project: { directory: temporaryDirectory, canonical: "/different-checkout" },
    },
    event: {
      subscribe: async function* (options: { signal: AbortSignal; types: string[] }) {
        signal = options.signal;
        types = options.types;
        signal.addEventListener("abort", () => send(), { once: true });
        while (!signal.aborted) {
          const pending = await new Promise<Pending | undefined>((resolve) => { send = resolve; });
          if (!pending) return;
          // The consumer resumes the generator only after awaiting the JSONL write.
          try { yield pending.event; } finally { pending.done(); }
        }
      },
    },
    rpc: {
      register: async (definition: unknown) => {
        expect(definition).toBe(PermissionAuditRpc);
        if (failRpc === "register") throw new Error("registration failed");
        return { events: { emit: async (name: string, data: { message: string }) => {
          notifications.push({ name, data });
          if (failRpc === "emit") throw new Error("notification failed");
        } } };
      },
    },
  } as any);
  cleanup = async () => {
    errors.mockRestore();
    await dispose?.();
    expect(signal.aborted).toBe(true);
  };
  return {
    errors, notifications, types,
    emit(type: string, data: Record<string, unknown>, directory?: string) {
      const event = { type, data, location: directory ? { directory } : undefined };
      return new Promise<void>((done) => send({ event, done }));
    },
  };
}

const request = {
  id: "per-1", sessionID: "session-1", action: "bash", resources: ["git status", "git show *"],
  metadata: { token: "private" }, message: "private", save: ["private"],
};
const reply = { requestID: "per-1", sessionID: "session-1", reply: "once" };

test("records only permission prompts and replies in private hourly JSONL", async () => {
  const project = join(temporaryDirectory, "project");
  const nestedDirectory = join(project, "nested");
  await mkdir(nestedDirectory, { recursive: true });
  execFileSync("git", ["init", "--quiet", project]);
  const { emit, types } = await setup();
  expect(types).toContain("permission.asked");
  expect(types).toContain("permission.replied");
  // A resumed session has no session.created in this subscription.
  await emit("permission.asked", request, nestedDirectory);
  await emit("permission.replied", reply);
  await emit("session.tool.ended", request);
  await emit("permission.asked", { ...request, resources: [{ token: "private" }] });
  await emit("permission.replied", { ...reply, reply: { token: "private" } });

  const files = await readdir(logDirectory);
  expect(files).toHaveLength(1);
  expect((await stat(logDirectory)).mode & 0o777).toBe(0o700);
  expect((await stat(join(logDirectory, files[0]))).mode & 0o777).toBe(0o600);
  const contents = await readFile(join(logDirectory, files[0]), "utf8");
  expect(contents).not.toContain("private");
  const records = contents.trimEnd().split("\n").map((line) => JSON.parse(line));
  expect(records).toHaveLength(2);
  expect(files[0]).toBe(`${records[0].timestamp.slice(0, 13)}.jsonl`);
  expect(records[0]).toEqual({
    timestamp: expect.any(String), event: "request", requestId: "per-1", projectRoot: project,
    permission: "bash", patterns: ["git status", "git show *"],
  });
  expect(records[1]).toEqual({
    timestamp: expect.any(String), event: "reply", requestId: "per-1", projectRoot: project,
    reply: "once",
  });
});

test("uses the session location and clears stale roots after move or deletion", async () => {
  const { emit } = await setup();
  const first = join(temporaryDirectory, "first");
  const second = join(temporaryDirectory, "second");
  await mkdir(first);
  await mkdir(second);
  const sessionID = request.sessionID;
  await emit("session.created", { sessionID, location: { directory: first } });
  await emit("permission.asked", request);
  await emit("session.moved", { sessionID, location: { directory: second } });
  await emit("permission.asked", request);
  await emit("session.deleted", { sessionID });
  await emit("permission.replied", reply);
  const [file] = await readdir(logDirectory);
  const contents = await readFile(join(logDirectory, file), "utf8");
  expect(contents.trimEnd().split("\n").map((line) => JSON.parse(line).projectRoot))
    .toEqual([first, second, temporaryDirectory]);
});

test("rotates JSONL files by event hour without discarding earlier records", async () => {
  const { emit } = await setup();
  setSystemTime(new Date("2026-01-01T04:59:59Z"));
  await emit("permission.asked", request);
  setSystemTime(new Date("2026-01-01T05:00:00Z"));
  await emit("permission.replied", { ...reply, reply: "always" });
  expect((await readdir(logDirectory)).sort()).toEqual(["2026-01-01T04.jsonl", "2026-01-01T05.jsonl"]);
});

test("logs every failure, deduplicates sanitized notifications until recovery and tolerates broken RPC", async () => {
  const blockedPath = join(temporaryDirectory, "opencode");
  await writeFile(blockedPath, "occupied");
  const { emit, errors, notifications } = await setup("emit");
  await emit("permission.asked", { ...request, resources: ["secret-command"] });
  await emit("permission.replied", { ...reply, reply: "reject" });
  expect(errors.mock.calls).toHaveLength(2);
  expect(notifications).toHaveLength(1);
  expect(notifications[0]).toEqual({
    name: "writeFailed", data: { message: expect.stringContaining("Cannot write permission audit log") },
  });
  expect(errors.mock.calls[0]).toEqual([`[permission-audit] ${notifications[0].data.message}`]);
  expect(JSON.stringify([errors.mock.calls, notifications])).not.toContain("secret-command");
  await rm(blockedPath);
  await emit("permission.replied", reply);
  expect(await readdir(logDirectory)).toHaveLength(1);
  await rm(blockedPath, { recursive: true });
  await writeFile(blockedPath, "occupied");
  await emit("permission.asked", request);
  expect(notifications).toHaveLength(2);
});

test("audit writes still work if notification registration fails", async () => {
  const { emit, errors } = await setup("register");
  await emit("permission.asked", request);
  expect(await readdir(logDirectory)).toHaveLength(1);
  expect(errors.mock.calls).toHaveLength(1);
});

test("rejects a symlinked audit directory without blocking the request", async () => {
  const target = join(temporaryDirectory, "outside");
  await mkdir(target);
  await mkdir(join(temporaryDirectory, "opencode"));
  await symlink(target, logDirectory);
  const { emit, errors } = await setup();
  await emit("permission.asked", request);
  expect(errors.mock.calls).toHaveLength(1);
  expect(await readdir(target)).toEqual([]);
});

test("TUI only shows local audit failures and unsubscribes on cleanup", async () => {
  mock.module("@opencode/plugin/tui", () => ({ Plugin: { define: (plugin: unknown) => plugin } }));
  const { default: tui } = await import("../opencode/plugins/permission-audit/tui");
  const show = mock((_toast: unknown) => {});
  const unsubscribe = mock(() => {});
  let notify!: (event: unknown) => void;
  const dispose = await tui.setup({
    client: { rpc: (definition: unknown) => {
      expect(definition).toBe(PermissionAuditRpc);
      return { events: { on(name: string, handler: typeof notify) {
        expect(name).toBe("writeFailed");
        notify = handler;
        return unsubscribe;
      } } };
    } },
    data: { location: { default: () => ({ directory: temporaryDirectory }) } },
    ui: { toast: { show } },
  } as any);
  const data = { message: "Cannot write permission audit log" };
  notify({ location: { directory: "/other" }, data });
  notify({ location: { directory: temporaryDirectory }, data });
  expect(show.mock.calls).toEqual([[{ title: "Permission audit", message: data.message, variant: "error" }]]);
  await dispose?.();
  expect(unsubscribe).toHaveBeenCalledTimes(1);
});
