import { afterEach, expect, spyOn, test } from "bun:test";
import { SequentialThinkingReminderPlugin } from "../opencode/plugins/sequential-thinking-reminder/index";

let cleanup: (() => void) | undefined;
afterEach(() => cleanup?.());

async function setup() {
  const hooks = new Map<string, (event: any) => Promise<void> | void>();
  const rpcEvents: Array<{ name: string; data: any }> = [];
  const hook = async (name: string, callback: any) => hooks.set(name, callback);
  let send: (event: unknown) => void;
  const log = spyOn(console, "warn").mockImplementation(() => {});
  const dispose = await (SequentialThinkingReminderPlugin as any).setup({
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
    session: { hook },
    tool: { hook },
    rpc: {
      register: async () => ({
        events: {
          emit: async (name: string, data: any) =>
            rpcEvents.push({ name, data }),
        },
      }),
    },
  });
  cleanup = () => {
    dispose();
    log.mockRestore();
  };
  async function emit(type: string, data: Record<string, unknown>) {
    send({ type, data });
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return {
    rpcEvents,
    log,
    emit,
    thought(
      sessionID: string,
      assistantMessageID: string,
      ordinal = 0,
      text = "thought",
    ) {
      return emit("session.reasoning.ended", {
        sessionID,
        assistantMessageID,
        ordinal,
        text,
      });
    },
    async context(sessionID: string) {
      const system: { type: string; text: string }[] = [];
      await hooks.get("context")!({ sessionID, system });
      return system;
    },
    tool(
      sessionID: string,
      status: string,
      tool = "sequential-thinking_sequentialthinking",
    ) {
      return hooks.get("execute.after")!({ sessionID, tool, status });
    },
  };
}

test("emits active once and injects the reminder on the next request after two thoughts", async () => {
  const plugin = await setup();
  expect(await plugin.context("one")).toEqual([]);
  expect(plugin.rpcEvents).toEqual([
    {
      name: "active",
      data: {
        sessionID: "one",
        message: "Monitoring reasoning thoughts and sequential-thinking usage.",
      },
    },
  ]);
  await plugin.thought("one", "a");
  expect(await plugin.context("one")).toEqual([]);
  await plugin.thought("one", "b");
  const message =
    "The agent has completed 2 reasoning thoughts without using the sequential-thinking tool. Use sequential-thinking before continuing.";
  expect(await plugin.context("one")).toEqual([
    { type: "text", text: `[Sequential-thinking reminder]\n${message}` },
  ]);
  expect(await plugin.context("one")).toEqual([]);
  expect(plugin.rpcEvents).toHaveLength(2);
  expect(plugin.rpcEvents[1]).toEqual({
    name: "reminder",
    data: { sessionID: "one", message, thoughtCount: 2, level: 1 },
  });
  expect(
    plugin.log.mock.calls.some(([line]) => line.includes("reminder emitted")),
  ).toBe(true);
});

test("counts distinct nonempty ended ordinals, never starts, deltas or duplicates", async () => {
  const plugin = await setup();
  const data = { sessionID: "one", assistantMessageID: "a", ordinal: 1 };
  await plugin.emit("session.reasoning.started", data);
  await plugin.emit("session.reasoning.delta", { ...data, text: "streaming" });
  await plugin.thought("one", "a", 0);
  await plugin.thought("one", "a", 0);
  await plugin.thought("one", "a", 2, "   ");
  expect(await plugin.context("one")).toEqual([]);
  await plugin.thought("one", "a", 1);
  expect((await plugin.context("one"))[0].text).toContain(
    "completed 2 reasoning thoughts",
  );
});

test("resets only on a successful sequential-thinking call, without recounting old events", async () => {
  const plugin = await setup();
  await plugin.thought("one", "a");
  await plugin.thought("one", "b");
  await plugin.tool("one", "error");
  await plugin.tool("one", "completed", "read");
  await plugin.tool("two", "completed");
  expect(await plugin.context("one")).toHaveLength(1);
  await plugin.tool("one", "completed");
  await plugin.thought("one", "b");
  await plugin.thought("one", "c");
  expect(await plugin.context("one")).toEqual([]);
  await plugin.thought("one", "d");
  expect(await plugin.context("one")).toHaveLength(1);
  expect(plugin.rpcEvents.at(-1)?.data).toMatchObject({
    thoughtCount: 2,
    level: 1,
  });
});

test("a successful call before the context hook cancels a pending reminder", async () => {
  const plugin = await setup();
  await plugin.thought("one", "a");
  await plugin.thought("one", "b");
  await plugin.tool("one", "completed");
  expect(await plugin.context("one")).toEqual([]);
  expect(
    plugin.log.mock.calls.some(([line]) => line.includes("counter reset")),
  ).toBe(true);
});

test("escalates every two thoughts and clears only the deleted session", async () => {
  const plugin = await setup();
  await plugin.thought("two", "a");
  await plugin.thought("two", "b");
  for (let i = 1; i <= 6; i++) {
    await plugin.thought("one", String(i));
    if (i === 3) await plugin.emit("session.deleted", { sessionID: "two" });
    expect(await plugin.context("one")).toHaveLength(i % 2 === 0 ? 1 : 0);
  }
  expect(await plugin.context("two")).toEqual([]);
  expect(
    plugin.rpcEvents
      .filter(({ name }) => name === "reminder")
      .map(({ data }) => [data.thoughtCount, data.level]),
  ).toEqual([
    [2, 1],
    [4, 2],
    [6, 3],
  ]);
});
