import { afterEach, expect, mock, test } from "bun:test";
import { redactRecord, redactText, sliceCapture } from "../opencode/plugins/agentmemory-capture/privacy";
import { transportAllowed } from "../opencode/plugins/agentmemory-capture/transport";

mock.module("@opencode/plugin", () => ({ Plugin: { define: (plugin: any) => plugin } }));

const originalFetch = globalThis.fetch;
const originalError = console.error;
const envKeys = ["AGENTMEMORY_URL", "AGENTMEMORY_SECRET", "AGENTMEMORY_PROJECT_NAME", "OPENCODE_AGENTMEMORY_DEBUG"];
const originalEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
const cleanups: Array<() => Promise<void>> = [];
let moduleId = 0;

// Resuming the generator after yield acknowledges that the consumer awaited its handler.
// Unlike a microtask flush, emit therefore also waits for nested fetch/json awaits.
function contextFor() {
  type Pending = { event: any; done: () => void };
  const events: Pending[] = [];
  let wake: ((pending: Pending | undefined) => void) | undefined;
  let subscriptionSignal: AbortSignal | undefined;
  const hooks = new Map<string, (event: any) => Promise<void> | void>();
  const toolHooks = new Map<string, (event: any) => Promise<void> | void>();
  const commands = new Map<string, any>();
  const prompts: any[] = [];
  const context = {
    app: { version: "2.6.6" },
    location: { directory: process.cwd() },
    command: { transform: async (register: any) => register({ add: (command: any) => commands.set(command.name, command) }) },
    event: { subscribe: async function* ({ signal, types }: { signal: AbortSignal; types: string[] }) {
      subscriptionSignal = signal;
      const abort = () => { wake?.(undefined); wake = undefined; };
      signal.addEventListener("abort", abort, { once: true });
      try {
        while (!signal.aborted) {
          const pending = events.shift() ?? await new Promise<Pending | undefined>((resolve) => { wake = resolve; });
          wake = undefined;
          if (!pending) break;
          try {
            if (types.includes(pending.event.type)) yield pending.event;
          } finally { pending.done(); }
        }
      } finally {
        signal.removeEventListener("abort", abort);
        for (const pending of events.splice(0)) pending.done();
      }
    } },
    session: {
      get: async ({ sessionID }: any) => ({ id: sessionID, location: { directory: process.cwd() }, time: { idle: 1 } }),
      prompt: async (event: any) => { prompts.push(event); },
      hook: async (name: string, callback: any) => {
      hooks.set(name, callback);
      return { dispose: async () => { hooks.delete(name); } };
    } },
    tool: { hook: async (name: string, callback: any) => {
      toolHooks.set(name, callback);
      return { dispose: async () => { toolHooks.delete(name); } };
    } },
  };
  return {
    context,
    hooks,
    toolHooks, commands, prompts,
    after: (event: any) => toolHooks.get("execute.after")!(event),
    get signal() { return subscriptionSignal; },
    emit(event: any) {
      return new Promise<void>((done) => {
        const pending = { event, done };
        if (wake) { const resolve = wake; wake = undefined; resolve(pending); }
        else events.push(pending);
      });
    },
    async prompt(sessionID: string, text: string, extra: any = {}) {
      const hook = hooks.get("prompt");
      expect(hook).toBeDefined();
      await hook!({ sessionID, prompt: { text }, ...extra });
    },
    async modelContext(sessionID: string) {
      const event = { sessionID, system: [] as Array<{ type: string; text: string }>, messages: [], tools: {}, options: {} };
      const hook = hooks.get("context");
      expect(hook).toBeDefined();
      await hook!(event);
      return event.system.map((part) => part.text);
    },
  };
}

async function setup(url = "http://localhost:3111") {
  process.env.AGENTMEMORY_URL = url;
  process.env.AGENTMEMORY_SECRET = "test-only-secret";
  delete process.env.AGENTMEMORY_PROJECT_NAME;
  delete process.env.OPENCODE_AGENTMEMORY_DEBUG;
  const { AgentmemoryCapturePlugin } = await import(`../opencode/plugins/agentmemory-capture/index.ts?test=${++moduleId}`);
  const harness = contextFor();
  const cleanup = await (AgentmemoryCapturePlugin as any).setup(harness.context);
  cleanups.push(async () => {
    await cleanup();
    expect(harness.signal?.aborted).toBe(true);
  });
  return harness;
}

afterEach(async () => {
  try {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  } finally {
    globalThis.fetch = originalFetch;
    console.error = originalError;
    for (const key of envKeys) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
  }
});

async function capture() {
  const requests: Array<{ path: string; body: any }> = [];
  const observations: any[] = [];
  let end: Record<string, unknown> = { success: true, ended: true };
  globalThis.fetch = (async (url, init) => {
    const path = new URL(String(url)).pathname.replace("/agentmemory", "");
    const body = JSON.parse(String(init?.body));
    requests.push({ path, body });
    if (path === "/observe") observations.push(body);
    return Response.json(path === "/session/end" ? end : {});
  }) as typeof fetch;
  const plugin = await setup();
  return {
    ...plugin, observations, requests,
    paths: () => requests.map(({ path }) => path),
    endResult: (result: Record<string, unknown>) => { end = result; },
    command: (sessionID: string) => plugin.commands.get("session-end").execute({ sessionID, delivery: "queue" }),
  };
}

test("correlates permission replies only within the requesting session and consumes them once", async () => {
  const { emit, observations } = await capture();
  const sessionID = "session-1";
  await emit({ type: "permission.asked", data: {
    id: "per-1", sessionID, action: "shell", resources: ["git status", "git show *"], metadata: { token: "private" },
  } });
  for (const sid of ["other", sessionID, sessionID]) {
    await emit({ type: "permission.replied", data: { requestID: "per-1", sessionID: sid, reply: "once" } });
  }
  expect(observations.map((o) => o.hookType)).toEqual(["notification", "permission_replied"]);
  expect(observations[1].data).toEqual({
    permission_id: "per-1", response: "once", permission: "shell", pattern: "git status, git show *",
    patterns: ["git status", "git show *"], tool_call_id: null, title: "shell",
  });
  expect(JSON.stringify(observations)).not.toContain("private");
});

test("registers a fresh standalone session once even when the subscription misses creation", async () => {
  const { context, prompt, emit, paths, requests } = await capture();
  const sessionID = "late";
  context.session.get = async () => ({ id: sessionID, location: { directory: "/standalone" }, time: { created: 1, updated: 2 } } as any);
  await prompt(sessionID, "first");
  await emit({ type: "session.created", data: { sessionID, location: { directory: "/standalone" } } });
  await prompt(sessionID, "second");
  expect(paths()).toEqual(["/session/start", "/observe", "/observe"]);
  expect(requests[0].body).toMatchObject({ sessionId: sessionID, project: "standalone", cwd: "/standalone" });
});

test("does not restart a resumed session or treat literal prompt text as a command", async () => {
  const { prompt, paths } = await capture();
  await prompt("existing", "/session-end");
  expect(paths()).toEqual(["/observe"]);
});

test("only a confirmed session-end command stops capture and prompts for confirmation", async () => {
  const { command, endResult, prompt, modelContext, prompts, paths, after, emit } = await capture();
  endResult({ success: true, ended: false, reason: "not_found" });
  await expect(command("s")).rejects.toThrow("did not confirm");
  expect(prompts).toEqual([]);
  await prompt("s", "still open");
  endResult({ success: true, ended: true });
  await command("s");
  expect(prompts).toEqual([{ sessionID: "s", delivery: "queue", text: expect.stringContaining("should not be reused") }]);
  await prompt("s", "after end");
  await after({ sessionID: "s", tool: "read", id: "1", status: "completed", result: {} });
  await emit({ type: "session.execution.succeeded", data: { sessionID: "s" } });
  expect(await modelContext("s")).toEqual([]);
  await emit({ type: "session.deleted", data: { sessionID: "s" } });
  expect(paths()).toEqual(["/session/end", "/observe", "/session/end", "/crystals/auto", "/consolidate-pipeline"]);
});

test("session deletion ends the matching backend session without repeating completed work", async () => {
  const { emit, endResult, paths, requests } = await capture();
  endResult({ success: true, ended: false, reason: "already_completed" });
  await emit({ type: "session.deleted", data: { sessionID: "removed" } });
  expect(paths()).toEqual(["/session/end"]);
  expect(requests[0].body).toEqual({ sessionId: "removed" });
});

test("summarizes on completed execution and successful compaction, not on telemetry or normal text", async () => {
  const { emit, paths } = await capture();
  const data = { sessionID: "s", assistantMessageID: "a" };
  await emit({ type: "session.renamed", data: { ...data, title: "new" } });
  await emit({ type: "session.text.ended", data: { ...data, text: "do not record normal messages" } });
  await emit({ type: "session.step.ended", data: { ...data, finish: "stop" } });
  await emit({ type: "session.compaction.failed", data });
  expect(paths()).toEqual([]);
  await emit({ type: "session.compaction.ended", data: { ...data, reason: "manual", text: "summary" } });
  await emit({ type: "session.execution.succeeded", data });
  await emit({ type: "session.status", data: { ...data, status: { type: "idle" } } });
  expect(paths()).toEqual(["/summarize"]);
  await emit({ type: "session.execution.started", data });
  await emit({ type: "session.execution.succeeded", data });
  expect(paths()).toEqual(["/summarize", "/summarize"]);
});

test("summarizes again when a model step follows automatic compaction", async () => {
  const { emit, requests } = await capture();
  const data = { sessionID: "s", assistantMessageID: "a" };
  await emit({ type: "session.compaction.ended", data: { ...data, reason: "auto", text: "summary" } });
  await emit({ type: "session.execution.succeeded", data: { sessionID: "other" } });
  await emit({ type: "session.step.started", data });
  await emit({ type: "session.execution.succeeded", data });
  expect(requests.map(({ path, body }) => [path, body.sessionId])).toEqual([
    ["/summarize", "s"], ["/summarize", "other"], ["/summarize", "s"],
  ]);
});

test("captures nonempty final reasoning, retry and status messages, but not deltas", async () => {
  const { emit, observations } = await capture();
  const data = { sessionID: "s", assistantMessageID: "msg", ordinal: 0 };
  await emit({ type: "session.reasoning.delta", data: { ...data, delta: "streaming" } });
  for (const text of ["  ", "  fixture text  "]) {
    await emit({ type: "session.reasoning.ended", data: { ...data, text } });
    await emit({ type: "session.retry.scheduled", data: { ...data, attempt: 2, error: { message: text } } });
    await emit({ type: "session.status", data: { sessionID: "s", status: { type: "retry", attempt: 2, message: text } } });
  }
  expect(observations.map(({ hookType, data }) => [hookType, data])).toEqual([
    ["reasoning", { messageID: "msg", text: "fixture text" }],
    ["retry_attempt", { messageID: "msg", attempt: 2, error: "fixture text" }],
    ["session_status", { status_type: "retry", attempt: 2, message: "fixture text" }],
  ]);
});

test("reports provider failures without recording raw response bodies", async () => {
  const { emit, observations } = await capture();
  const error = { type: "provider", message: "provider timeout", response: { body: "private" } };
  await emit({ type: "session.step.failed", data: { sessionID: "s", assistantMessageID: "a", error } });
  await emit({ type: "session.execution.failed", data: { sessionID: "s", error } });
  expect(observations[0]).toMatchObject({ hookType: "assistant_message", data: { messageID: "a", error: "provider timeout" } });
  expect(observations[1]).toMatchObject({ hookType: "post_tool_failure", data: { tool_name: "session.error" } });
  expect(JSON.stringify(observations)).not.toContain("private");
});

test("captures tool errors and filters empty AgentMemory results for structured and text output", async () => {
  const { after, observations } = await capture();
  const event = { sessionID: "s", tool: "agentmemory_memory_smart_search", status: "completed", input: {}, codemode: true };
  await after({ ...event, id: "empty", result: { output: { results: [] } } });
  await after({ ...event, id: "empty2", result: { content: [{ type: "text", text: '{"results":[]}' }] } });
  await after({ ...event, id: "found", result: { output: { results: ["hit"] } } });
  await after({ ...event, id: "failed", status: "error", error: { message: "denied Bearer private" } });
  expect(observations.map((o) => o.hookType)).toEqual(["post_tool_use", "post_tool_failure"]);
  expect(observations[0].data.tool_output).toContain("hit");
  expect(observations[1].data).toMatchObject({ call_id: "failed", tool_output: expect.stringContaining("denied") });
  expect(JSON.stringify(observations)).not.toContain("private");
});

test("uses successful todo and edit results, and changed files from the final step", async () => {
  const { emit, after, observations } = await capture();
  const sessionID = "s";
  const base = { sessionID, status: "completed" };
  await after({ ...base, id: "todo", tool: "todowrite", input: { todos: [{ content: "verify", status: "completed" }] }, result: {} });
  await after({ ...base, id: "edit", tool: "edit", input: {}, result: { metadata: { files: [{ file: "a.ts", additions: 2, deletions: 1 }] } } });
  await emit({ type: "session.step.ended", data: { sessionID, assistantMessageID: "a", files: ["a.ts"], snapshot: "snap" } });
  expect(observations.map((o) => o.hookType)).toEqual(["post_tool_use", "task_completed", "post_tool_use", "session_diff", "patch_applied"]);
  expect(observations[1].data.completed).toEqual([{ content: "verify" }]);
  expect(observations[3].data).toMatchObject({ files: ["a.ts"], additions: 2, deletions: 1 });
  expect(observations[4].data).toEqual({ messageID: "a", files: ["a.ts"], hash: "snap" });
});

test("redacts nested compound secret keys without changing correlation IDs or source records", () => {
  const source = {
    sessionId: "session-private",
    call_id: "call-private",
    tool_call_id: "tool-private",
    nested: [{
      serviceApiKey: "api-key-value",
      service_token: "token-value",
      "db.password": "password-value",
      "client-secret": "secret-value",
      authorization: "authorization-value",
      credentials: { user: "credential-user", pass: "credential-pass" },
      summary: "non-secret content",
    }],
  };
  const redacted = redactRecord(source);
  expect(redacted).toMatchObject({
    sessionId: "session-private",
    call_id: "call-private",
    tool_call_id: "tool-private",
    nested: [{
      serviceApiKey: "[REDACTED_SECRET]",
      service_token: "[REDACTED_SECRET]",
      "db.password": "[REDACTED_SECRET]",
      "client-secret": "[REDACTED_SECRET]",
      authorization: "[REDACTED_SECRET]",
      credentials: "[REDACTED_SECRET]",
      summary: "non-secret content",
    }],
  });
  for (const secret of ["api-key-value", "token-value", "password-value", "secret-value", "authorization-value", "credential-user", "credential-pass"]) {
    expect(JSON.stringify(redacted)).not.toContain(secret);
  }
  expect(source.nested[0].serviceApiKey).toBe("api-key-value");
  expect(source.nested[0].credentials.pass).toBe("credential-pass");
});

test("redacts Bearer, URL credentials and complete or unterminated PEM before capture truncation", () => {
  const text = [
    "Authorization: Bearer bearer-fixture-value",
    "https://fixture-user:fixture-password@example.test/path",
    "-----BEGIN PRIVATE KEY-----\nfixture-pem-value\n-----END PRIVATE KEY-----",
    "safe summary",
  ].join("\n");
  const safe = redactText(text);
  for (const secret of ["bearer-fixture-value", "fixture-user", "fixture-password", "fixture-pem-value"]) {
    expect(safe).not.toContain(secret);
  }
  expect(safe).toContain("example.test/path");
  expect(safe).toContain("safe summary");
  expect(redactText("-----BEGIN RSA PRIVATE KEY-----\nunterminated-pem-value")).not.toContain("unterminated-pem-value");

  // Truncating first would preserve the credential prefix without its closing delimiter.
  expect(sliceCapture(`Bearer ${"a".repeat(200)}`, 24)).not.toContain("aaaa");
  expect(sliceCapture(`https://fixture-user:${"p".repeat(200)}@example.test`, 40)).not.toContain("fixture-user");
  expect(sliceCapture({ serviceApiKey: "key-prefix-".repeat(200) }, 40)).not.toContain("key-prefix");
});

test("text redaction remains stable across capture and transport passes", () => {
  const text = 'Authorization: Bearer fixture-secret\napi_key=[REDACTED_SECRET]\nclientSecret="fixture-client-secret"';
  const once = redactText(text);
  expect(redactText(once)).toBe(once);
  expect(redactText('{"authorization":{"scheme":"Bearer","detail":"safe"},"summary":"keep"}'))
    .toBe('{"authorization":{"scheme":"Bearer","detail":"safe"},"summary":"keep"}');
  expect(once).not.toContain("fixture-secret");
  expect(once).not.toContain("fixture-client-secret");
  expect(redactText("safe <private>outer <private>inner-secret</private> outer-secret</private> tail"))
    .toBe("safe [REDACTED_SECRET] tail");
  expect(redactText("safe <private>unterminated-secret")).toBe("safe [REDACTED_SECRET]");
  expect(redactRecord({ privateKey: "private-value", PRIVATE_KEY: "other-private-value" }))
    .toEqual({ privateKey: "[REDACTED_SECRET]", PRIVATE_KEY: "[REDACTED_SECRET]" });
});

test("redacts nested JSON strings without consuming enclosing object or array boundaries", () => {
  const text = '{"config":{"password":"fixture-password"},"items":[{"clientSecret":"fixture-client"}],"summary":"keep"}';
  const once = redactText(text);
  expect(once).not.toContain("fixture-password");
  expect(once).not.toContain("fixture-client");
  expect(redactText(once)).toBe(once);
  expect(JSON.parse(once)).toMatchObject({ config: { password: "[REDACTED_SECRET]" }, summary: "keep" });
});

test("capture truncation preserves Unicode boundaries and handles absent or unserializable values", () => {
  expect(sliceCapture("中😀文", 2)).toBe("中");
  expect(sliceCapture("中😀文", 3)).toBe("中😀");
  expect(sliceCapture("😀😀", 3)).toBe("😀");
  expect(sliceCapture("中😀文", 4)).toBe("中😀文");
  expect(sliceCapture(null, 10)).toBe("");
  const cyclic: any = {};
  cyclic.self = cyclic;
  expect(sliceCapture(cyclic, 10)).toBe("");
});

test("redacts prompt, tool input/output and nested metadata on the actual outbound payload", async () => {
  const requests: Array<{ url: string; body: any }> = [];
  globalThis.fetch = (async (url, init) => {
    requests.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  const plugin = await setup();
  const prompt = [
    "retain prompt context",
    '{"config":{"password":"nested-prompt-secret"}}',
    "Bearer prompt-bearer-value",
    "https://prompt-user:prompt-password@example.test/path",
    "-----BEGIN PRIVATE KEY-----\nprompt-pem-value\n-----END PRIVATE KEY-----",
    `Bearer ${"prompt-long-secret-".repeat(1000)}`,
  ].join("\n");
  await plugin.prompt("session-redaction", prompt);
  await plugin.after({
    sessionID: "session-redaction", id: "call-redaction", tool: "read", status: "completed",
    input: { filePath: "safe.ts", connection: { serviceApiKey: "input-key-value" } },
    result: {
      content: [{ type: "text", text: `Bearer ${"output-secret-".repeat(1000)}` }],
      metadata: { nested: [{ clientSecret: "metadata-secret-value", detail: "Bearer metadata-bearer-value" }] },
    },
  });
  const observations = requests.filter((request) => request.url.endsWith("/observe")).map((request) => request.body);
  expect(observations).toHaveLength(2);
  expect(observations[0]).toMatchObject({ sessionId: "session-redaction", hookType: "prompt_submit" });
  expect(observations[0].data.prompt).toContain("retain prompt context");
  expect(observations[0].data.prompt.length).toBeLessThanOrEqual(8000);
  expect(prompt).toContain("prompt-bearer-value");
  expect(observations[1]).toMatchObject({ sessionId: "session-redaction", data: { call_id: "call-redaction", tool_name: "read" } });
  expect(observations[1].data.tool_input).toContain("safe.ts");
  expect(observations[1].data.metadata.nested).toHaveLength(1);
  expect(observations[1].data.tool_output.length).toBeLessThanOrEqual(8000);
  for (const secret of ["nested-prompt-secret", "prompt-bearer-value", "prompt-user", "prompt-password", "prompt-pem-value", "prompt-long-secret-", "input-key-value", "output-secret-", "metadata-secret-value", "metadata-bearer-value"]) {
    expect(JSON.stringify(requests)).not.toContain(secret);
  }
});

test("preserves protocol IDs only at their owning payload roots, not nested metadata", async () => {
  const observations: any[] = [];
  globalThis.fetch = (async (url, init) => {
    if (String(url).endsWith("/observe")) observations.push(JSON.parse(String(init?.body)));
    return Response.json({});
  }) as typeof fetch;
  const plugin = await setup();
  const sessionID = "Bearer session-protocol-id";
  await plugin.after({
    sessionID, id: "Bearer call-protocol-id", tool: "read", status: "completed", input: {},
    result: { content: "safe output", metadata: {
      call_id: "Bearer nested-call-secret", sessionId: "Bearer nested-session-secret",
    } },
  });
  const assistantMessageID = "Bearer message-protocol-id";
  await plugin.emit({ type: "session.inbox.delivered", data: { sessionID, inboxID: "Bearer parent-protocol-id" } });
  await plugin.emit({ type: "session.step.started", data: {
    assistantMessageID, sessionID, agent: "build", started: 10,
    model: { id: "Bearer model-protocol-id", providerID: "Bearer provider-protocol-id" },
  } });
  await plugin.emit({ type: "session.step.failed", created: 20, data: {
    sessionID, assistantMessageID, error: { type: "failure", message: "fixture error" },
  } });
  await plugin.after({ sessionID, id: "Bearer subtask-protocol-id", tool: "subagent", status: "completed",
    input: { prompt: "safe prompt", agent: "general" }, result: { content: "started" } });
  await plugin.emit({ type: "permission.asked", data: {
    id: "Bearer permission-protocol-id", sessionID, action: "read", resources: ["safe.ts"],
    source: { type: "tool", id: "Bearer permission-call-id", messageID: assistantMessageID },
  } });
  await plugin.emit({ type: "permission.replied", data: {
    requestID: "Bearer permission-protocol-id", sessionID, reply: "once",
  } });
  expect(observations).toHaveLength(6);
  expect(observations.every((observation) => observation.sessionId === sessionID)).toBe(true);
  expect(observations.find((observation) => observation.hookType === "post_tool_use").data.call_id).toBe("Bearer call-protocol-id");
  expect(observations.find((observation) => observation.hookType === "assistant_message").data).toMatchObject({
    messageID: "Bearer message-protocol-id", parentID: "Bearer parent-protocol-id",
    modelID: "Bearer model-protocol-id", providerID: "Bearer provider-protocol-id",
  });
  expect(observations.find((observation) => observation.hookType === "subagent_start").data.subtask_id).toBe("Bearer subtask-protocol-id");
  expect(observations.find((observation) => observation.hookType === "permission_replied").data).toMatchObject({
    permission_id: "Bearer permission-protocol-id", tool_call_id: "Bearer permission-call-id",
  });
  expect(JSON.stringify(observations)).not.toContain("nested-call-secret");
  expect(JSON.stringify(observations)).not.toContain("nested-session-secret");
});

for (const url of ["http://localhost:3111", "http://127.0.0.1:3111", "http://127.23.4.5:3111", "http://[::1]:3111", "https://localhost:3111", "https://memory.example.test"]) {
  test(`allows safe transport for ${url}`, () => {
    expect(transportAllowed(url)).toBe(true);
  });
}

for (const url of ["http://memory.example.test", "http://localhost.example.test", "http://127.0.0.1.example.test", "http://192.168.1.1", "ftp://localhost", "file:///etc/passwd", "not a url", "https://", ""]) {
  test(`blocks unsafe or malformed transport ${JSON.stringify(url)}`, () => {
    expect(transportAllowed(url)).toBe(false);
  });
}

for (const url of ["http://127.0.0.1:3111", "https://memory.example.test"]) {
  test(`post and postJson disable redirects with safe transport ${url}`, async () => {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    globalThis.fetch = (async (url, init) => {
      requests.push({ url: String(url), init: init! });
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    const plugin = await setup(url);
    await plugin.prompt("session-transport", "safe prompt");
    await plugin.modelContext("session-transport");
    expect(requests.some((request) => request.url.endsWith("/observe"))).toBe(true);
    expect(requests.some((request) => request.url.endsWith("/context"))).toBe(true);
    for (const request of requests) {
      expect(request.url.startsWith(url)).toBe(true);
      expect(request.init.redirect).toBe("error");
    }
  });
}

for (const url of ["http://memory.example.test", "not a url"]) {
  test(`post and postJson block ${JSON.stringify(url)} and warn only once`, async () => {
    const requests: string[] = [];
    const warnings: unknown[][] = [];
    console.error = (...args) => { warnings.push(args); };
    globalThis.fetch = (async (url) => {
      requests.push(String(url));
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    const plugin = await setup(url);
    await plugin.prompt("session-blocked", "first prompt");
    await plugin.modelContext("session-blocked");
    await plugin.prompt("session-blocked", "second prompt");
    await plugin.modelContext("session-blocked");
    expect(requests).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(JSON.stringify(warnings)).not.toContain("test-only-secret");
  });
}

test("uses the upstream eventId format without merging distinct prompts or sessions", async () => {
  const { prompt, observations } = await capture();
  await prompt("s", "hello", { messageID: "msg" });
  await prompt("s", "hello", { messageID: "msg" });
  await prompt("s", "hello", { messageID: "other" });
  await prompt("s", "updated", { messageID: "msg" });
  await prompt("other", "hello", { messageID: "msg" });
  await prompt("s", "hello");
  const ids = observations.map((o) => o.eventId);
  expect(ids[0]).toBe("evp_6d90338d086cf91857cf542ba355dba5");
  expect(ids[1]).toBe(ids[0]);
  expect(new Set(ids.slice(1, 5)).size).toBe(4);
  expect(observations[5]).not.toHaveProperty("eventId");
  expect(JSON.stringify(observations)).not.toContain('"msg"');
});

test("hashes redacted tool data consistently across metadata order and measured duration", async () => {
  const { toolHooks, after, observations } = await capture();
  const call = { sessionID: "s", id: "call", tool: "read", status: "completed", input: {} };
  await toolHooks.get("execute.before")!(call);
  await after({ ...call, result: { content: "ok", metadata: { key: 1, password: "first-secret" } } });
  await after({ ...call, result: { content: "ok", metadata: { password: "second-secret", key: 1 } } });
  await after({ ...call, result: { content: "changed", metadata: { key: 1, password: "first-secret" } } });
  expect(observations[0].data.duration_ms).toBeNumber();
  expect(observations[1].data.duration_ms).toBeNull();
  expect(observations[0].eventId).toMatch(/^evp_[0-9a-f]{32}$/);
  expect(observations[1].eventId).toBe(observations[0].eventId);
  expect(observations[2].eventId).not.toBe(observations[0].eventId);
  expect(JSON.stringify(observations)).not.toContain("-secret");
});

test("replaying a failed step after consuming its start keeps both derived identities stable", async () => {
  const { emit, observations } = await capture();
  const step = { sessionID: "s", assistantMessageID: "m" };
  await emit({ type: "session.step.started", data: { ...step, started: 1, agent: "build", model: { id: "model" } } });
  const failed = { type: "session.step.failed", id: "step", created: 3, data: {
    ...step, files: ["x.ts"], error: { message: "failure" },
  } };
  await emit(failed);
  await emit({ ...failed, created: 4 });
  const ids = observations.map((o) => o.eventId);
  expect(ids).toHaveLength(4);
  expect(ids.every((id) => /^evp_[0-9a-f]{32}$/.test(id))).toBe(true);
  expect(ids[0]).not.toBe(ids[1]);
  expect(ids.slice(2)).toEqual(ids.slice(0, 2));
});

test("uses a finite host timestamp only when no event ID is available", async () => {
  const { emit, observations } = await capture();
  for (const created of [0, 0, 1, NaN]) {
    await emit({ type: "session.execution.failed", created, data: { sessionID: "s", error: { message: "failure" } } });
  }
  const ids = observations.map((o) => o.eventId);
  expect(ids[0]).toMatch(/^evp_[0-9a-f]{32}$/);
  expect(ids[0]).toBe(ids[1]);
  expect(ids[2]).not.toBe(ids[0]);
  expect(ids[3]).toBeUndefined();
});

test("reports HTTP failures once per endpoint until recovery without logging payloads or retrying", async () => {
  const warnings: unknown[][] = [];
  console.error = (...args) => { warnings.push(args); };
  const statuses = [200, 201, 202, 400, 401, 422, 503, 503, 202, 503];
  let sent = 0;
  globalThis.fetch = (async (url) => {
    if (!String(url).endsWith("/observe")) return Response.json({});
    return new Response("private response", { status: statuses[sent++] });
  }) as typeof fetch;
  const plugin = await setup();
  for (const status of statuses) await plugin.prompt("secret-session", `private prompt ${status}`);
  expect(sent).toBe(statuses.length);
  expect(warnings).toEqual([400, 401, 422, 503, 503].map((status) => [
    `[agentmemory] POST /observe failed: HTTP ${status}`,
  ]));
});

test("keeps capture nonfatal on timeout, transport failure and JSON endpoint rejection", async () => {
  const warnings: unknown[][] = [];
  console.error = (...args) => { warnings.push(args); };
  let attempts = 0;
  globalThis.fetch = (async (url) => {
    if (String(url).endsWith("/context")) return new Response("private response", { status: 401 });
    if (String(url).endsWith("/observe")) {
      if (++attempts === 1) throw new DOMException("private timeout", "TimeoutError");
      throw new Error("private network details");
    }
    return Response.json({});
  }) as typeof fetch;
  const plugin = await setup();
  await plugin.prompt("s", "first");
  await plugin.modelContext("s");
  await plugin.prompt("s", "second");
  expect(warnings).toEqual([
    ["[agentmemory] POST /observe failed: timeout"],
    ["[agentmemory] POST /context failed: HTTP 401"],
    ["[agentmemory] POST /observe failed: request failed"],
  ]);
});

test("preserves the parent session identity on session start while redacting its title", async () => {
  const starts: any[] = [];
  globalThis.fetch = (async (url, init) => {
    if (String(url).endsWith("/session/start")) starts.push(JSON.parse(String(init?.body)));
    return Response.json({});
  }) as typeof fetch;
  const plugin = await setup();
  await plugin.emit({ type: "session.created", data: {
    sessionID: "Bearer child-session-id", parentID: "Bearer parent-session-id", title: "Bearer title-secret", location: { directory: process.cwd() },
  } });
  expect(starts).toHaveLength(1);
  expect(starts[0]).toMatchObject({ sessionId: "Bearer child-session-id", parentID: "Bearer parent-session-id" });
  expect(starts[0].title).not.toContain("title-secret");
});

test("refreshes a resumed continuation's cached context on its first new prompt", async () => {
  let attempts = 0;
  globalThis.fetch = (async (url) => {
    if (String(url).endsWith("/context")) return Response.json({ context: `resumed-context-${++attempts}` });
    return Response.json({});
  }) as typeof fetch;
  const plugin = await setup();
  expect(await plugin.modelContext("resumed-session")).toContain("resumed-context-1");
  await plugin.prompt("resumed-session", "new task after reload");
  const refreshed = await plugin.modelContext("resumed-session");
  expect(refreshed).toContain("resumed-context-2");
  expect(refreshed).not.toContain("resumed-context-1");
  expect(await plugin.modelContext("resumed-session")).toContain("resumed-context-2");
  expect(attempts).toBe(2);
});

test("attaches instructions and cached start context to every model call without refetching", async () => {
  const requests: string[] = [];
  globalThis.fetch = (async (url) => {
    requests.push(String(url));
    return Response.json(String(url).endsWith("/session/start") ? { context: "cached start context" } : {});
  }) as typeof fetch;
  const plugin = await setup();
  await plugin.emit({ type: "session.created", data: { sessionID: "session-cached", location: { directory: process.cwd() } } });
  await plugin.prompt("session-cached", "first admitted prompt");
  for (let i = 0; i < 3; i++) {
    const system = await plugin.modelContext("session-cached");
    expect(system.filter((text) => text.includes("<agentmemory-instructions>"))).toHaveLength(1);
    expect(system.filter((text) => text === "cached start context")).toHaveLength(1);
  }
  expect(requests.filter((url) => url.endsWith("/session/start"))).toHaveLength(1);
  expect(requests.filter((url) => url.endsWith("/context"))).toHaveLength(0);
});

test("caches a successful empty context until the next prompt", async () => {
  let attempts = 0;
  globalThis.fetch = (async (url) => {
    if (String(url).endsWith("/context")) {
      attempts++;
      return Response.json({ context: attempts === 1 ? "" : "new prompt context" });
    }
    return Response.json({});
  }) as typeof fetch;
  const plugin = await setup();
  await plugin.prompt("session-empty-context", "first prompt");
  for (let i = 0; i < 2; i++) {
    const system = await plugin.modelContext("session-empty-context");
    expect(system).toHaveLength(1);
    expect(system[0]).toContain("<agentmemory-instructions>");
  }
  expect(attempts).toBe(1);
  await plugin.prompt("session-empty-context", "next prompt");
  expect(await plugin.modelContext("session-empty-context")).toContain("new prompt context");
  expect(attempts).toBe(2);
});

test("refreshes retrieved context for each prompt and reuses it on tool continuations", async () => {
  const contextRequests: any[] = [];
  globalThis.fetch = (async (url, init) => {
    if (String(url).endsWith("/context")) {
      contextRequests.push(JSON.parse(String(init?.body)));
      return Response.json({ context: `retrieval-${contextRequests.length}` });
    }
    return Response.json({});
  }) as typeof fetch;
  const plugin = await setup();
  await plugin.prompt("session-refresh", "first task");
  expect(await plugin.modelContext("session-refresh")).toContain("retrieval-1");
  expect(await plugin.modelContext("session-refresh")).toContain("retrieval-1");
  expect(contextRequests).toHaveLength(1);
  await plugin.prompt("session-refresh", "second task");
  const refreshed = await plugin.modelContext("session-refresh");
  expect(refreshed).toContain("retrieval-2");
  expect(refreshed).not.toContain("retrieval-1");
  expect(await plugin.modelContext("session-refresh")).toContain("retrieval-2");
  expect(contextRequests).toHaveLength(2);
  expect(contextRequests.every((request) => request.sessionId === "session-refresh")).toBe(true);
});

for (const failure of ["network", "http", "missing context"]) {
  test(`retries context retrieval after ${failure} failure without suppressing instructions`, async () => {
    let attempts = 0;
    globalThis.fetch = (async (url) => {
      if (String(url).endsWith("/context")) {
        attempts++;
        if (attempts === 1) {
          if (failure === "network") throw new Error("fixture network failure");
          if (failure === "http") return Response.json({}, { status: 503 });
          return Response.json({});
        }
        return Response.json({ context: "retried context" });
      }
      return Response.json({});
    }) as typeof fetch;
    const plugin = await setup();
    await plugin.prompt("session-retry-context", "recover retrieval");
    const first = await plugin.modelContext("session-retry-context");
    expect(first.filter((text) => text.includes("<agentmemory-instructions>"))).toHaveLength(1);
    expect(first).not.toContain("retried context");
    for (let i = 0; i < 2; i++) {
      const system = await plugin.modelContext("session-retry-context");
      expect(system.filter((text) => text.includes("<agentmemory-instructions>"))).toHaveLength(1);
      expect(system).toContain("retried context");
    }
    expect(attempts).toBe(2);
  });
}

test("enrichment carries each session's current project rather than the last active session", async () => {
  const requests: Array<{ url: string; body: any }> = [];
  globalThis.fetch = (async (url, init) => {
    requests.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return Response.json({ context: "fixture context" });
  }) as typeof fetch;
  const plugin = await setup();
  await plugin.emit({ type: "session.created", data: { sessionID: "session-alpha", location: { directory: "/capture-project-alpha" } } });
  await plugin.emit({ type: "session.created", data: { sessionID: "session-beta", location: { directory: "/capture-project-beta" } } });
  const before = plugin.toolHooks.get("execute.before");
  expect(before).toBeDefined();
  for (const sessionID of ["session-alpha", "session-beta"]) {
    await before!({ sessionID, tool: "read", input: { filePath: `${sessionID}.ts` } });
    expect(await plugin.modelContext(sessionID)).toContain("fixture context");
  }
  const enrich = requests.filter((request) => request.url.endsWith("/enrich")).map((request) => request.body);
  expect(enrich).toEqual([
    { sessionId: "session-alpha", project: "capture-project-alpha", files: ["session-alpha.ts"], toolName: "enrich_inject" },
    { sessionId: "session-beta", project: "capture-project-beta", files: ["session-beta.ts"], toolName: "enrich_inject" },
  ]);
});
