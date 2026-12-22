import { afterEach, expect, spyOn, test } from "bun:test";
import { AgentsMDReminderPlugin } from "../opencode/plugins/agents-md-reminder/index";

let cleanup: (() => void) | undefined;
afterEach(() => cleanup?.());

async function setup() {
  const hooks = new Map<string, (event: any) => Promise<void> | void>();
  let send: (event: unknown) => void;
  const log = spyOn(console, "warn").mockImplementation(() => {});
  const dispose = await (AgentsMDReminderPlugin as any).setup({
    event: {
      subscribe: async function* ({ signal }: { signal: AbortSignal }) {
        signal.addEventListener("abort", () => send(null), { once: true });
        while (!signal.aborted) {
          const event = await new Promise((resolve) => {
            send = resolve;
          });
          if (!signal.aborted) yield event;
        }
      },
    },
    session: {
      hook: async (name: string, callback: any) => hooks.set(name, callback),
    },
  });
  cleanup = () => {
    dispose();
    log.mockRestore();
  };
  return {
    log,
    async emit(type: string, sessionID: string) {
      send({ type, data: { sessionID } });
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
    async call(sessionID: string) {
      const system: { type: string; text: string }[] = [];
      await hooks.get("context")!({ sessionID, system });
      return system;
    },
  };
}

test("reminds every tenth primary request, independently per session", async () => {
  const plugin = await setup();
  for (let i = 0; i < 9; i++) expect(await plugin.call("one")).toEqual([]);
  expect(await plugin.call("two")).toEqual([]);
  const output = await plugin.call("one");
  expect(output).toHaveLength(1);
  expect(output[0].text).toContain("[AGENTS.md reminder]");
  expect(output[0].text).toContain("全局 AGENTS.md");
  expect(await plugin.call("one")).toEqual([]);
  expect(plugin.log).toHaveBeenCalledTimes(1);
  expect(plugin.log.mock.calls[0][0]).toContain("periodic");
});

test("only successful compaction reminds on the next primary request and resets the interval", async () => {
  const plugin = await setup();
  for (let i = 0; i < 8; i++) await plugin.call("one");
  await plugin.emit("session.compaction.failed", "two");
  await plugin.emit("session.compaction.ended", "one");
  expect(await plugin.call("two")).toEqual([]);
  expect(await plugin.call("one")).toHaveLength(1);
  expect(plugin.log.mock.calls[0][0]).toContain("after_compaction");
  expect(await plugin.call("one")).toEqual([]);
  expect(plugin.log).toHaveBeenCalledTimes(1);
});

test("accepts the compaction result delivered during the first context hook", async () => {
  const plugin = await setup();
  await plugin.emit("session.compaction.started", "one");
  const first = plugin.call("one");
  await plugin.emit("session.compaction.ended", "one");
  expect(await first).toHaveLength(1);
  expect(await plugin.call("one")).toEqual([]);
  await plugin.emit("session.compaction.started", "one");
  await plugin.emit("session.compaction.failed", "one");
  expect(await plugin.call("one")).toEqual([]);
});

test("coalesces periodic and post-compaction reminders and clears deleted sessions", async () => {
  const plugin = await setup();
  for (let i = 0; i < 9; i++) await plugin.call("one");
  await plugin.emit("session.compaction.ended", "one");
  expect(await plugin.call("one")).toHaveLength(1);
  expect(plugin.log.mock.calls[0][0]).toContain("after_compaction");
  await plugin.emit("session.compaction.ended", "one");
  await plugin.emit("session.deleted", "one");
  expect(await plugin.call("one")).toEqual([]);
});

test("continues the model call when reminder logging fails", async () => {
  const plugin = await setup();
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    plugin.log.mockImplementation(() => {
      throw new Error("log unavailable");
    });
    for (let i = 0; i < 9; i++) await plugin.call("one");
    expect(await plugin.call("one")).toHaveLength(1);
    expect(error).toHaveBeenCalledTimes(1);
  } finally {
    error.mockRestore();
  }
});
