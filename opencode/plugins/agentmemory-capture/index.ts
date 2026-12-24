import { Plugin } from "@opencode/plugin";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { redactRecord, sliceCapture as safeSlice } from "./privacy";
import { isLoopbackUrl, transportAllowed } from "./transport";

const API = process.env.AGENTMEMORY_URL || "http://localhost:3111";
// OpenCode reports tool names in lowercase ("read", "edit", ...); matching is
// case-insensitive at the call site so a future casing change cannot silently
// kill file enrichment again.
const FILE_TOOLS = new Set(["read", "write", "edit", "glob", "grep"]);
const FILE_KEYS = ["filePath", "file_path", "path", "file", "pattern"];
const MAX_STASHED_FILES = 20;
const SESSION_END_COMMAND = "session-end";

const DEBUG = process.env.OPENCODE_AGENTMEMORY_DEBUG === "1";
function usableSecret(value: unknown): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed || (trimmed.startsWith("${") && trimmed.endsWith("}")))
    return "";
  return trimmed;
}

function readAgentmemoryFile(name: string): string {
  try {
    return readFileSync(join(homedir(), ".agentmemory", name), "utf-8");
  } catch {
    return "";
  }
}

function envFileSecret(): string {
  let found = "";
  for (const line of readAgentmemoryFile(".env").split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    if (
      trimmed
        .slice(0, eq)
        .replace(/^export\s+/, "")
        .trim() !== "AGENTMEMORY_SECRET"
    )
      continue;
    let value = trimmed.slice(eq + 1).trim();
    const quote = value[0];
    const close = quote === '"' || quote === "'" ? value.indexOf(quote, 1) : -1;
    if (close > 0) value = value.slice(1, close);
    else if (value.includes(" #")) value = value.slice(0, value.indexOf(" #"));
    found = usableSecret(value);
  }
  return found;
}

function resolveSecret(url: string, explicit: string | undefined): string {
  const configured = usableSecret(explicit);
  if (configured) return configured;
  if (!isLoopbackUrl(url)) return "";
  return envFileSecret() || usableSecret(readAgentmemoryFile("secret"));
}

const SECRET = resolveSecret(API, process.env.AGENTMEMORY_SECRET);

function authHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (SECRET) headers["Authorization"] = `Bearer ${SECRET}`;
  return headers;
}

let warnedTransport = false;
function canSend(): boolean {
  if (transportAllowed(API)) return true;
  if (!warnedTransport) {
    warnedTransport = true;
    console.error(
      "[agentmemory] Capture disabled: AGENTMEMORY_URL must use HTTPS or loopback HTTP.",
    );
  }
  return false;
}

// Match AgentMemory's canonical JSON for observation identity, including nested metadata.
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object")
    return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  const fields = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
  return `{${fields.join(",")}}`;
}

// Redact content fields without changing protocol identities or routing scope.
function requestBody(path: string, body: Record<string, unknown>): string {
  const { sessionId, project, cwd, hookType, timestamp, identity, ...content } = body;
  const safe = redactRecord(content);
  if (path === "/session/start" && "parentID" in content)
    safe.parentID = content.parentID;
  if (hookType && content.data && typeof content.data === "object") {
    const data = content.data as Record<string, unknown>;
    const safeData = safe.data as Record<string, unknown>;
    for (const key of [
      "call_id",
      "tool_call_id",
      "permission_id",
      "subtask_id",
      "messageID",
      "parentID",
      "modelID",
      "providerID",
    ]) {
      if (key in data) safeData[key] = data[key];
    }
    if (identity) {
      // Local timers and cached step details can be absent on redelivery.
      const stable = { ...safeData };
      delete stable.duration_ms;
      if (hookType === "assistant_message") {
        for (const key of ["parentID", "modelID", "providerID", "mode"])
          delete stable[key];
      }
      const digest = createHash("sha256")
        .update(canonicalJson([sessionId, hookType, identity, stable]))
        .digest("hex");
      safe.eventId = `evp_${digest.slice(0, 32)}`;
    }
  }
  return JSON.stringify({
    ...safe,
    sessionId,
    project,
    cwd,
    hookType,
    timestamp,
  });
}

// Keys are fixed endpoint paths. Never log URLs, exception text or payloads.
const lastFailure = new Map<string, string>();
function reportFailure(path: string, reason: string): null {
  if (DEBUG || lastFailure.get(path) !== reason)
    console.error(`[agentmemory] POST ${path} failed: ${reason}`);
  lastFailure.set(path, reason);
  return null;
}

async function post(
  path: string,
  body: Record<string, unknown>,
  timeoutMs = 5000,
  readJson = false,
): Promise<unknown | null> {
  if (!canSend()) return null;
  try {
    const res = await fetch(`${API}/agentmemory${path}`, {
      method: "POST",
      headers: authHeaders(),
      body: requestBody(path, body),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return reportFailure(path, `HTTP ${res.status}`);
    const result = readJson ? await res.json() : null;
    lastFailure.delete(path);
    return result;
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError")
      return reportFailure(path, "timeout");
    return reportFailure(path, "request failed");
  }
}

function postJson(path: string, body: Record<string, unknown>) {
  return post(path, body, 5000, true);
}

async function observe(
  source: { id?: string; eventID?: string; created?: number },
  sessionId: string,
  hookType: string,
  data: Record<string, unknown>,
): Promise<void> {
  if (endedSessions.has(sessionId)) return;
  const proj = projectFor(sessionId);
  const hostId = source.id ?? source.eventID;
  // Without host identity, leave deduplication to the server.
  const identity = hostId
    ? ["host", hostId]
    : Number.isFinite(source.created)
      ? ["time", source.created]
      : undefined;
  await post("/observe", {
    identity,
    hookType,
    sessionId,
    project: proj.name,
    cwd: proj.cwd,
    timestamp: new Date().toISOString(),
    data,
  });
}

const endedSessions = new Set<string>();
// Default scope resolved at plugin init (same resolution order as the hooks'
// resolveProject: env override, git toplevel basename, cwd basename). In a
// long-lived OpenCode process serving multiple directories these defaults are
// only a fallback — attribution is per-session via sessionProjects, resolved
// from each session's own directory at session.created. Module-level-only
// state recorded home-directory sessions under whatever repo loaded first.
let defaultProjectName: string | null = null;
let defaultProjectCwd: string | null = null;
const sessionProjects = new Map<string, { name: string; cwd: string }>();

function projectFor(sessionId: string): {
  name: string | null;
  cwd: string | null;
} {
  const p = sessionProjects.get(sessionId);
  return p ?? { name: defaultProjectName, cwd: defaultProjectCwd };
}

const projectNameCache = new Map<string, string>();

function resolveProjectName(dir: string): string {
  const explicit = process.env.AGENTMEMORY_PROJECT_NAME?.trim();
  if (explicit) return explicit;
  const cached = projectNameCache.get(dir);
  if (cached !== undefined) return cached;
  try {
    const top = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: dir,
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
    }).trim();
    if (top) {
      const name = basename(top);
      projectNameCache.set(dir, name);
      return name;
    }
  } catch {
    // not a git repo, fall through
  }
  const fallback = basename(dir) || dir;
  projectNameCache.set(dir, fallback);
  return fallback;
}
const stashedFiles = new Map<string, Set<string>>();
type PermissionRequest = {
  permission: string;
  patterns: string[];
  title: string;
  toolCallId: string | null;
};
const permissionRequests = new Map<string, Map<string, PermissionRequest>>();
// V2 context transforms are request-local: reuse retrieval, not injection.
// Session-start context serves the first turn; each later prompt invalidates it.
const startContextCache = new Map<string, string>();
const pendingStartContexts = new Set<string>();

function stashFor(sid: string): Set<string> {
  let s = stashedFiles.get(sid);
  if (!s) {
    s = new Set<string>();
    stashedFiles.set(sid, s);
  }
  return s;
}

function permissionRequestMapFor(sid: string): Map<string, PermissionRequest> {
  let s = permissionRequests.get(sid);
  if (!s) {
    s = new Map<string, PermissionRequest>();
    permissionRequests.set(sid, s);
  }
  return s;
}

function pruneSessionMaps(sid: string): void {
  stashedFiles.delete(sid);
  permissionRequests.delete(sid);
  sessionProjects.delete(sid);
}

function hasEmptyMemorySearchResult(
  toolName: string,
  output: unknown,
): boolean {
  const searchTools = ["recall", "search", "patterns", "sessions", "history"];
  if (
    !toolName.startsWith("agentmemory_memory_") ||
    !searchTools.some((name) => toolName.includes(name))
  ) {
    return false;
  }
  let value = output;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return false;
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const result = value as Record<string, unknown>;
  return Array.isArray(result.results) && result.results.length === 0;
}

const AGENTMEMORY_INSTRUCTIONS = `<agentmemory-instructions>
You have access to agentmemory for persistent cross-session memory. Use these tools proactively.

CORE TOOLS:

memory_save — Save an insight, decision, or fact to long-term memory.
  Required: content (text), concepts (2-5 comma-separated keywords), type (pattern/preference/architecture/bug/workflow/fact)
  Optional: files (comma-separated paths)
  Use when: user says "remember this", after discovering a bug, after making an architectural decision, after learning a project convention.

memory_recall — Search past observations by keywords.
  Use when: user says "recall", "what did we do", "do you remember", or needs context from past sessions.

memory_smart_search — Hybrid semantic+keyword search with progressive disclosure.
  Use when: you need the most relevant past context, fuzzy/conceptual searches, or recall doesn't find what you need.

memory_sessions — List recent sessions with status and observation counts.
  Use when: user asks about session/past history, "what did we work on".

memory_file_history — Get past observations about specific files (across all sessions).
  Use when: you're about to edit a file and want to know its history, common pitfalls, or past edits.

memory_lesson_save — Save a lesson learned (what worked, what to avoid).
  Use when: you discover a pattern that could help future sessions avoid mistakes.

memory_lesson_recall — Search lessons by query. Returns lessons sorted by confidence.
  Use when: before making a decision, check if past lessons apply.

memory_governance_delete — Delete specific memories. Requires explicit user confirmation.
  Use when: user says "forget this", "delete that memory".

memory_patterns — Detect recurring patterns across sessions.
  Use when: you want to understand project-level trends over time.

memory_consolidate — Run the 4-tier memory consolidation pipeline.
  Use when: you want to compress and organize accumulated session observations.

All memory tools start with \`agentmemory_memory_\`. Use the exact names as they appear in your tool list. Tool results are JSON. Always check what was returned before presenting to the user.
</agentmemory-instructions>`;

function extractFilePaths(args: Record<string, unknown>): string[] {
  const files: string[] = [];
  for (const key of FILE_KEYS) {
    const val = args[key];
    if (typeof val === "string" && val.length > 0) {
      files.push(val);
    }
  }
  return files;
}

function stashFiles(sid: string, files: string[]) {
  const stash = stashFor(sid);
  for (const file of files) stash.add(file);
  while (stash.size > MAX_STASHED_FILES)
    stash.delete(stash.values().next().value!);
}

export const AgentmemoryCapturePlugin = Plugin.define({
  id: "agentmemory-capture",
  async setup(ctx) {
    defaultProjectCwd = ctx.location.directory;
    defaultProjectName = resolveProjectName(defaultProjectCwd);
    const starting = new Map<string, Promise<void>>();
    const steps = new Map<
      string,
      {
        assistantMessageID: string;
        agent: string;
        model: { id: string; providerID: string };
        started: number;
      }
    >();
    const parents = new Map<string, string>();
    const summarizedAtCompaction = new Set<string>();
    const tools = new Map<string, Map<string, number>>();

    type SessionDetails = {
      location: { directory: string };
      title?: string;
      parentID?: string;
      version?: string;
    };
    function setProject(sid: string, cwd: string) {
      sessionProjects.set(sid, { name: resolveProjectName(cwd), cwd });
    }

    // Standalone runs can create the session before loading plugins. Only
    // register a fresh session: /session/start resets an existing startedAt.
    async function startSession(sid: string, details?: SessionDetails) {
      if (!details) {
        const info = await ctx.session
          .get({ sessionID: sid })
          .catch(() => null);
        if (!info || endedSessions.has(sid)) return;
        setProject(sid, info.location.directory);
        if (info.outcome || info.time.idle != null || info.time.busy != null)
          return;
        details = info;
      } else {
        setProject(sid, details.location.directory);
      }
      const project = projectFor(sid);
      const result = await postJson("/session/start", {
        sessionId: sid,
        project: project.name,
        cwd: project.cwd,
        title: details.title ?? null,
        parentID: details.parentID ?? null,
        version: details.version ?? ctx.app.version,
      });
      if (
        result &&
        typeof result === "object" &&
        "context" in result &&
        typeof result.context === "string" &&
        !endedSessions.has(sid)
      ) {
        startContextCache.set(sid, result.context);
        pendingStartContexts.add(sid);
      }
    }

    function ensureSession(sid: string, details?: SessionDetails) {
      const pending = starting.get(sid);
      if (pending) return pending;
      if (sessionProjects.has(sid) || endedSessions.has(sid)) return;
      const start = startSession(sid, details).finally(() =>
        starting.delete(sid),
      );
      starting.set(sid, start);
      return start;
    }

    function clearSession(sid: string) {
      pruneSessionMaps(sid);
      startContextCache.delete(sid);
      pendingStartContexts.delete(sid);
      steps.delete(sid);
      parents.delete(sid);
      summarizedAtCompaction.delete(sid);
      tools.delete(sid);
    }

    async function endSession(sid: string) {
      await starting.get(sid);
      if (endedSessions.has(sid)) return true;
      const result = (await postJson("/session/end", { sessionId: sid })) as {
        success?: boolean;
        ended?: boolean;
        reason?: string;
      } | null;
      if (
        result?.success !== true ||
        (result.ended !== true && result.reason !== "already_completed")
      )
        return false;
      endedSessions.add(sid);
      clearSession(sid);
      if (result.ended) {
        void post("/crystals/auto", { olderThanDays: 7 }, 30000);
        void post("/consolidate-pipeline", { tier: "all", force: true }, 30000);
      }
      return true;
    }

    await ctx.command.transform((editor) => {
      editor.add({
        name: SESSION_END_COMMAND,
        description: "End the current AgentMemory session",
        async execute({ sessionID, delivery }) {
          if (!(await endSession(sessionID)))
            throw new Error(
              "AgentMemory did not confirm session end. Retry /session-end.",
            );
          await ctx.session.prompt({
            sessionID,
            delivery,
            text: "Do not call tools. Reply briefly that the AgentMemory session has ended and that this OpenCode session should not be reused.",
          });
        },
      });
    });

    const controller = new AbortController();
    void (async () => {
      for await (const event of ctx.event.subscribe({
        signal: controller.signal,
        types: [
          "session.created",
          "session.moved",
          "session.deleted",
          "session.status",
          "session.execution.started",
          "session.execution.succeeded",
          "session.execution.failed",
          "session.compaction.ended",
          "session.inbox.delivered",
          "session.step.started",
          "session.step.ended",
          "session.step.failed",
          "session.reasoning.ended",
          "session.retry.scheduled",
          "permission.asked",
          "permission.replied",
        ],
      })) {
        const sid = event.data.sessionID;
        if (event.type === "session.deleted") {
          if (!(await endSession(sid)))
            console.error(
              "[agentmemory] Session deletion was not confirmed by AgentMemory",
            );
          clearSession(sid);
          endedSessions.delete(sid);
          continue;
        }
        if (endedSessions.has(sid)) continue;
        switch (event.type) {
          case "session.created":
            await ensureSession(sid, event.data);
            break;
          case "session.moved":
            setProject(sid, event.data.location.directory);
            startContextCache.delete(sid);
            pendingStartContexts.delete(sid);
            stashedFiles.delete(sid);
            break;
          case "session.execution.started":
            summarizedAtCompaction.delete(sid);
            break;
          case "session.execution.succeeded":
            // Manual compaction also completes an execution, without a new step.
            if (!summarizedAtCompaction.delete(sid))
              await post("/summarize", { sessionId: sid });
            break;
          case "session.compaction.ended":
            summarizedAtCompaction.add(sid);
            await post("/summarize", { sessionId: sid });
            break;
          case "session.execution.failed":
            await observe(event, sid, "post_tool_failure", {
              tool_name: "session.error",
              tool_input: "",
              tool_output: safeSlice(event.data.error.message, 8000),
            });
            break;
          case "session.status": {
            const { status } = event.data;
            if (status.type !== "retry") break;
            const message = safeSlice(status.message, 2000).trim();
            if (message)
              await observe(event, sid, "session_status", {
                status_type: status.type,
                attempt: status.attempt,
                message,
              });
            break;
          }
          case "session.inbox.delivered":
            parents.set(sid, event.data.inboxID);
            break;
          case "session.step.started":
            summarizedAtCompaction.delete(sid);
            steps.set(sid, event.data);
            break;
          case "session.step.ended":
          case "session.step.failed": {
            const step = steps.get(sid);
            const {
              assistantMessageID: messageID,
              files,
              snapshot,
            } = event.data;
            const start =
              step?.assistantMessageID === messageID ? step : undefined;
            if (start) steps.delete(sid);
            if (files?.length) {
              stashFiles(sid, files);
              await observe(event, sid, "patch_applied", {
                messageID,
                hash: snapshot,
                files,
              });
            }
            if (event.type === "session.step.ended") break;
            const { tokens, cost, finish, error } = event.data;
            await observe(event, sid, "assistant_message", {
              messageID,
              parentID: parents.get(sid),
              modelID: start?.model.id,
              providerID: start?.model.providerID,
              mode: start?.agent,
              cost: cost ?? 0,
              finish: finish ?? null,
              error: safeSlice(error.message, 2000),
              duration_ms: start ? event.created - start.started : null,
              tokens: {
                input: tokens?.input ?? 0,
                output: tokens?.output ?? 0,
                reasoning: tokens?.reasoning ?? 0,
                cache_read: tokens?.cache.read ?? 0,
                cache_write: tokens?.cache.write ?? 0,
              },
            });
            break;
          }
          case "session.reasoning.ended": {
            const text = safeSlice(event.data.text, 4000).trim();
            if (text)
              await observe(event, sid, "reasoning", {
                messageID: event.data.assistantMessageID,
                text,
              });
            break;
          }
          case "session.retry.scheduled": {
            const error = safeSlice(event.data.error.message, 2000).trim();
            if (error)
              await observe(event, sid, "retry_attempt", {
                messageID: event.data.assistantMessageID,
                attempt: event.data.attempt,
                error,
              });
            break;
          }
          case "permission.asked": {
            const { id, action, resources, source, message } = event.data;
            const request = {
              permission: action,
              patterns: resources,
              title: message || action,
              toolCallId: source?.id ?? null,
            };
            permissionRequestMapFor(sid).set(id, request);
            await observe(event, sid, "notification", {
              notification_type: "permission_prompt",
              permission: action,
              patterns: resources,
              pattern: resources.join(", "),
              tool_call_id: request.toolCallId,
              title: request.title,
            });
            break;
          }
          case "permission.replied": {
            const { requestID, reply } = event.data;
            const request = permissionRequests.get(sid)?.get(requestID);
            if (!request) break;
            permissionRequests.get(sid)?.delete(requestID);
            await observe(event, sid, "permission_replied", {
              permission_id: requestID,
              response: reply,
              permission: request.permission,
              pattern: request.patterns.join(", "),
              patterns: request.patterns,
              tool_call_id: request.toolCallId,
              title: request.title,
            });
            break;
          }
        }
      }
    })().catch(() => {
      if (!controller.signal.aborted)
        console.error("[agentmemory] Event subscription failed");
    });

    await ctx.session.hook("prompt", async ({ sessionID: sid, prompt, messageID }) => {
      if (endedSessions.has(sid)) return;
      await ensureSession(sid);
      if (!pendingStartContexts.delete(sid)) startContextCache.delete(sid);
      const files = (prompt.files ?? [])
        .map((file) => (file.uri.startsWith("data:") ? file.name : file.uri))
        .filter((file): file is string => !!file);
      stashFiles(sid, files);
      await observe({ id: messageID }, sid, "prompt_submit", {
        agent: null,
        model: null,
        variant: null,
        prompt: safeSlice(prompt.text, 8000),
        files: files.slice(0, MAX_STASHED_FILES),
        parts_summary: ["text", ...files.map(() => "file")],
      });
    });

    await ctx.tool.hook(
      "execute.before",
      ({ sessionID: sid, tool, input, id }) => {
        if (endedSessions.has(sid)) return;
        let calls = tools.get(sid);
        if (!calls) tools.set(sid, (calls = new Map()));
        calls.set(id, Date.now());
        if (
          FILE_TOOLS.has(tool.toLowerCase()) &&
          input &&
          typeof input === "object"
        )
          stashFiles(sid, extractFilePaths(input as Record<string, unknown>));
      },
    );

    await ctx.tool.hook("execute.after", async (event) => {
      const { sessionID: sid, tool, id, input } = event;
      if (endedSessions.has(sid)) return;
      const calls = tools.get(sid);
      const start = calls?.get(id);
      calls?.delete(id);
      const common = {
        tool_name: tool,
        call_id: id,
        tool_input: safeSlice(input, 4000),
        duration_ms: start == null ? null : Date.now() - start,
      };
      if (event.status === "error") {
        await observe(event, sid, "post_tool_failure", {
          ...common,
          tool_output: safeSlice(event.error.message, 8000),
        });
        return;
      }
      const { content, output, metadata = {} } = event.result;
      const parts = typeof content === "string" ? [] : (content ?? []);
      const text =
        typeof content === "string"
          ? content
          : parts
              .map((part) => (part.type === "text" ? part.text : ""))
              .join("\n");
      if (hasEmptyMemorySearchResult(tool, output ?? text)) return;
      await observe(event, sid, "post_tool_use", {
        ...common,
        tool_output: safeSlice(text || output, 8000),
        title: metadata.title ?? null,
        metadata,
        attachments: parts.flatMap((part) =>
          part.type === "file" && part.name ? [part.name] : [],
        ),
      });
      const args = input as Record<string, unknown> | undefined;
      if (tool === "subagent" && args && !args.sessionID) {
        await observe(event, sid, "subagent_start", {
          subtask_id: id,
          agent: args.agent,
          prompt: safeSlice(args.prompt, 4000),
          description: safeSlice(args.description, 2000),
        });
      }
      if (tool === "todowrite" && Array.isArray(args?.todos)) {
        const todos = args.todos
          .slice(0, 100)
          .filter((todo) => typeof todo?.content === "string");
        const summary = ({
          content,
          priority,
        }: {
          content: string;
          priority?: string;
        }) => ({ content, priority });
        if (todos.length)
          await observe(event, sid, "task_completed", {
            completed: todos
              .filter((t) => t.status === "completed")
              .map(summary),
            in_progress: todos
              .filter((t) => t.status !== "completed")
              .map(summary),
            total: todos.length,
          });
      }
      if (Array.isArray(metadata.files)) {
        const diffs = metadata.files.filter(
          (f) =>
            typeof f?.file === "string" &&
            Number.isFinite(f.additions) &&
            Number.isFinite(f.deletions),
        );
        const additions = diffs.reduce((n, f) => n + f.additions, 0);
        const deletions = diffs.reduce((n, f) => n + f.deletions, 0);
        if (additions || deletions)
          await observe(event, sid, "session_diff", {
            files: diffs.map((f) => f.file),
            additions,
            deletions,
            diffs: diffs.slice(0, 50),
          });
      }
    });

    await ctx.session.hook("context", async ({ sessionID: sid, system }) => {
      if (endedSessions.has(sid)) return;
      system.push({ type: "text", text: AGENTMEMORY_INSTRUCTIONS });
      let memoryContext = startContextCache.get(sid);
      if (memoryContext === undefined) {
        const result = await postJson("/context", {
          sessionId: sid,
          project: projectFor(sid).name,
        });
        if (
          result &&
          typeof result === "object" &&
          "context" in result &&
          typeof result.context === "string" &&
          !endedSessions.has(sid)
        ) {
          memoryContext = result.context;
          startContextCache.set(sid, memoryContext);
        }
      }
      if (memoryContext) system.push({ type: "text", text: memoryContext });
      const stash = stashFor(sid);
      if (!stash.size) return;
      const files = [...stash].slice(0, 10);
      const result = await postJson("/enrich", {
        sessionId: sid,
        project: projectFor(sid).name,
        files,
        toolName: "enrich_inject",
      });
      if (
        result &&
        typeof result === "object" &&
        "context" in result &&
        typeof result.context === "string" &&
        result.context
      ) {
        system.push({ type: "text", text: result.context });
        for (const f of files) stash.delete(f);
      }
    });

    await ctx.session.hook("compaction", async ({ sessionID: sid, system }) => {
      if (endedSessions.has(sid)) return;
      const result = await postJson("/context", {
        sessionId: sid,
        project: projectFor(sid).name,
      });
      if (
        result &&
        typeof result === "object" &&
        "context" in result &&
        typeof result.context === "string" &&
        result.context
      )
        system.push({ type: "text", text: result.context });
    });

    return () => controller.abort();
  },
});

export default AgentmemoryCapturePlugin;
