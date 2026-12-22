import { Plugin } from "@opencode/plugin";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open } from "node:fs/promises";
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { PermissionAuditRpc } from "./rpc";

const run = promisify(execFile);

async function projectRoot(directory: string): Promise<string> {
  try {
    const { stdout } = await run("git", ["rev-parse", "--show-toplevel"], {
      cwd: directory,
    });
    return stdout.trim() || directory;
  } catch {
    return directory;
  }
}

export const PermissionAuditPlugin = Plugin.define({
  id: "permission-audit",
  async setup(ctx) {
    const audit = await ctx.rpc.register(PermissionAuditRpc, {}).catch(() => {
      console.error("[permission-audit] Cannot register write failure notifications");
    });
    const logDirectory = join(
      process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"),
      "opencode",
      "permission-audit",
    );
    const defaultRoot =
      ctx.location.project?.directory ?? (await projectRoot(ctx.location.directory));
    const sessionRoots = new Map<string, { directory: string; root: string }>();
    let lastWarning = "";

    async function rootFor(sessionID: string, directory?: string) {
      const cached = sessionRoots.get(sessionID);
      if (!directory || directory === cached?.directory)
        return cached?.root ?? defaultRoot;
      const root = directory === ctx.location.directory
        ? defaultRoot
        : await projectRoot(directory);
      sessionRoots.set(sessionID, { directory, root });
      return root;
    }

    async function reportFailure(error: unknown): Promise<void> {
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? String(error.code)
          : "unknown";
      const message = `Cannot write permission audit log (${code}); permission event was not recorded`;
      console.error(`[permission-audit] ${message}`);
      if (lastWarning === code) return;
      lastWarning = code;
      try {
        await audit?.events.emit("writeFailed", { message });
      } catch {
        // A failed notification must not stop the audit subscription.
      }
    }

    async function record(entry: Record<string, unknown>): Promise<void> {
      const timestamp = new Date().toISOString();
      const filename = join(logDirectory, `${timestamp.slice(0, 13)}.jsonl`);
      try {
        await mkdir(logDirectory, { recursive: true, mode: 0o700 });
        const directoryInfo = await lstat(logDirectory);
        if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink())
          throw new Error("invalid audit directory");
        await chmod(logDirectory, 0o700);
        const file = await open(
          filename,
          constants.O_APPEND |
            constants.O_CREAT |
            constants.O_WRONLY |
            constants.O_NOFOLLOW,
          0o600,
        );
        try {
          await file.chmod(0o600);
          const line = JSON.stringify({ timestamp, ...entry }) + "\n";
          const { bytesWritten } = await file.write(line);
          if (bytesWritten !== Buffer.byteLength(line))
            throw new Error("short write");
        } finally {
          await file.close();
        }
        lastWarning = "";
      } catch (error) {
        void reportFailure(error);
      }
    }

    const controller = new AbortController();
    void (async () => {
      for await (const event of ctx.event.subscribe({
        types: [
          "session.created",
          "session.moved",
          "session.deleted",
          "permission.asked",
          "permission.replied",
        ],
        signal: controller.signal,
      })) {
        const sessionID = event.data?.sessionID;
        if (typeof sessionID !== "string") continue;
        if (event.type === "session.deleted") {
          sessionRoots.delete(sessionID);
          continue;
        }
        if (event.type === "session.created" || event.type === "session.moved") {
          await rootFor(sessionID, event.data.location?.directory);
          continue;
        }
        // A resumed session can predate this subscription.
        const directory = event.location?.directory;
        if (event.type === "permission.asked") {
          const { id, action, resources } = event.data;
          if (
            typeof id !== "string" ||
            typeof action !== "string" ||
            !Array.isArray(resources) ||
            !resources.every((pattern) => typeof pattern === "string")
          )
            continue;
          await record({
            event: "request",
            requestId: id,
            projectRoot: await rootFor(sessionID, directory),
            permission: action,
            patterns: resources,
          });
        } else if (event.type === "permission.replied") {
          const { requestID, reply } = event.data;
          if (typeof requestID !== "string" || typeof reply !== "string")
            continue;
          await record({
            event: "reply",
            requestId: requestID,
            projectRoot: await rootFor(sessionID, directory),
            reply,
          });
        }
      }
    })().catch(() => {
      if (!controller.signal.aborted)
        console.error("[permission-audit] Event subscription failed");
    });

    return () => {
      controller.abort();
      sessionRoots.clear();
    };
  },
});

export default PermissionAuditPlugin;
