import { Plugin } from "@opencode/plugin";
import { SequentialThinkingReminderRpc } from "./rpc";

const THOUGHT_REMINDER_INTERVAL = 2;
const SEQUENTIAL_THINKING_TOOL_ID = "sequential-thinking_sequentialthinking";
const ACTIVE_MESSAGE =
  "Monitoring reasoning thoughts and sequential-thinking usage.";

type SessionState = {
  activeEmitted: boolean;
  countedParts: Set<string>;
  unpairedThoughts: number;
  reminderLevel: number;
  nextReminderAt: number;
};

export const SequentialThinkingReminderPlugin = Plugin.define({
  id: "sequential-thinking-reminder",
  async setup(ctx) {
    const states = new Map<string, SessionState>();
    const reminders = await ctx.rpc.register(SequentialThinkingReminderRpc, {});

    function getState(sessionID: string): SessionState {
      let state = states.get(sessionID);
      if (!state) {
        state = {
          activeEmitted: false,
          countedParts: new Set(),
          unpairedThoughts: 0,
          reminderLevel: 0,
          nextReminderAt: THOUGHT_REMINDER_INTERVAL,
        };
        states.set(sessionID, state);
      }
      return state;
    }

    async function emit(
      event: "active" | "reminder",
      data: Record<string, unknown>,
    ): Promise<void> {
      try {
        await reminders.events.emit(event, data);
      } catch (error) {
        console.error(
          `[sequential-thinking-reminder] Failed to emit ${event}`,
          error,
        );
      }
    }

    const controller = new AbortController();
    void (async () => {
      for await (const event of ctx.event.subscribe({
        types: ["session.reasoning.ended", "session.deleted"],
        signal: controller.signal,
      })) {
        if (event.type === "session.deleted") {
          states.delete(event.data.sessionID);
          continue;
        }
        if (event.type !== "session.reasoning.ended") continue;
        const { sessionID, assistantMessageID, ordinal, text } = event.data;
        if (!text.trim()) continue;
        const state = getState(sessionID);
        const key = `${assistantMessageID}:${ordinal}`;
        if (state.countedParts.has(key)) continue;
        state.countedParts.add(key);
        state.unpairedThoughts++;
      }
    })().catch((error) => {
      if (!controller.signal.aborted) {
        console.error(
          "[sequential-thinking-reminder] Event subscription failed",
          error,
        );
      }
    });

    await ctx.tool.hook("execute.after", ({ tool, status, sessionID }) => {
      if (tool !== SEQUENTIAL_THINKING_TOOL_ID || status !== "completed")
        return;
      const state = getState(sessionID);
      // Keep the deduplication keys so replayed parts cannot undo the reset.
      state.unpairedThoughts = 0;
      state.reminderLevel = 0;
      state.nextReminderAt = THOUGHT_REMINDER_INTERVAL;
      console.warn(
        `[sequential-thinking-reminder] ${sessionID}: counter reset`,
      );
    });

    await ctx.session.hook("context", async ({ sessionID, system }) => {
      const state = getState(sessionID);
      if (!state.activeEmitted) {
        state.activeEmitted = true;
        await emit("active", { sessionID, message: ACTIVE_MESSAGE });
        console.warn(
          `[sequential-thinking-reminder] ${sessionID}: guard active`,
        );
      }
      const thoughtCount = state.unpairedThoughts;
      if (thoughtCount < state.nextReminderAt) return;

      const level = ++state.reminderLevel;
      state.nextReminderAt = thoughtCount + THOUGHT_REMINDER_INTERVAL;
      const message = `The agent has completed ${thoughtCount} reasoning thoughts without using the sequential-thinking tool. Use sequential-thinking before continuing.`;
      system.push({
        type: "text",
        text: `[Sequential-thinking reminder]\n${message}`,
      });
      await emit("reminder", { sessionID, message, thoughtCount, level });
      console.warn(
        `[sequential-thinking-reminder] ${sessionID}: reminder emitted thoughtCount=${thoughtCount} level=${level}`,
      );
    });

    return () => {
      controller.abort();
      states.clear();
    };
  },
});

export default SequentialThinkingReminderPlugin;
