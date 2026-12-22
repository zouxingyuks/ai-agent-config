import { Plugin } from "@opencode/plugin";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const REMINDER_INTERVAL = 10;
const GLOBAL_AGENTS_PATH = join(homedir(), ".config", "opencode", "AGENTS.md");
const REMINDER =
  "继续前，请检查当前行动是否符合全局 AGENTS.md 的约束；按当前任务范围判断是否需要补充局部 AGENTS.md。";

type SessionState = {
  callsSinceReminder: number;
  compaction: "idle" | "pending" | "ended";
  missingRuleLogged: boolean;
};

function log(sessionID: string, message: string) {
  try {
    console.warn(`[agents-md-reminder] ${sessionID}: ${message}`);
  } catch (error) {
    console.error("[agents-md-reminder] Failed to log reminder", error);
  }
}

export const AgentsMDReminderPlugin = Plugin.define({
  id: "agents-md-reminder",
  async setup(ctx) {
    const sessions = new Map<string, SessionState>();
    const hasGlobalAgents = existsSync(GLOBAL_AGENTS_PATH);

    function getState(sessionID: string): SessionState {
      let state = sessions.get(sessionID);
      if (!state) {
        state = {
          callsSinceReminder: 0,
          compaction: "idle",
          missingRuleLogged: false,
        };
        sessions.set(sessionID, state);
      }
      return state;
    }

    const controller = new AbortController();
    void (async () => {
      for await (const event of ctx.event.subscribe({
        types: [
          "session.compaction.started",
          "session.compaction.ended",
          "session.compaction.failed",
          "session.deleted",
        ],
        signal: controller.signal,
      })) {
        const { sessionID } = event.data;
        switch (event.type) {
          case "session.deleted":
            sessions.delete(sessionID);
            break;
          case "session.compaction.started":
            getState(sessionID).compaction = "pending";
            break;
          case "session.compaction.ended":
            getState(sessionID).compaction = "ended";
            break;
          case "session.compaction.failed":
            getState(sessionID).compaction = "idle";
            break;
        }
      }
    })().catch((error) => {
      if (!controller.signal.aborted) {
        console.error("[agents-md-reminder] Event subscription failed", error);
      }
    });

    // V2 routes summary requests to the separate compaction hook.
    await ctx.session.hook("context", async ({ sessionID, system }) => {
      const state = getState(sessionID);
      if (!hasGlobalAgents) {
        if (!state.missingRuleLogged) {
          state.missingRuleLogged = true;
          log(sessionID, "Skipped reminder: global AGENTS.md was not found");
        }
        return;
      }

      // V2 can start the next context before delivering the queued ended event.
      // Yield once, without blocking a primary request on background compaction.
      if (state.compaction === "pending") {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      state.callsSinceReminder++;
      const afterCompaction = state.compaction === "ended";
      if (!afterCompaction && state.callsSinceReminder < REMINDER_INTERVAL) {
        return;
      }

      system.push({ type: "text", text: `[AGENTS.md reminder]\n${REMINDER}` });
      const trigger = afterCompaction ? "after_compaction" : "periodic";
      if (afterCompaction) state.compaction = "idle";
      state.callsSinceReminder = 0;
      log(sessionID, `Injected AGENTS.md reminder trigger=${trigger}`);
    });

    return () => {
      controller.abort();
      sessions.clear();
    };
  },
});

export default AgentsMDReminderPlugin;
