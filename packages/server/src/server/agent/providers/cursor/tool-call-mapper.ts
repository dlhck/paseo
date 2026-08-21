import type { AgentTaskItem, ToolCallDetail } from "../../agent-sdk-types.js";

export interface CursorMappedToolCall {
  name: string;
  detail: ToolCallDetail;
  status: "running" | "completed" | "failed";
  error: string | null;
  /** Set for todo tool calls so the session can emit a todo timeline item too. */
  todos?: AgentTaskItem[];
}

type JsonRecord = Record<string, unknown>;

const TOOL_CALL_SUFFIX = "ToolCall";
export const CURSOR_REJECTED_TOOL_ERROR = "Rejected by Cursor's permission policy";

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(record: JsonRecord | null | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" ? value : undefined;
}

function readNumber(record: JsonRecord | null | undefined, key: string): number | undefined {
  const value = record?.[key];
  return typeof value === "number" ? value : undefined;
}

function readStringArray(record: JsonRecord | null | undefined, key: string): string[] | undefined {
  const value = record?.[key];
  if (!Array.isArray(value)) {
    return undefined;
  }
  return value.filter((entry): entry is string => typeof entry === "string");
}

function stringifyUnknown(value: unknown): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value === "string") {
    return value;
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

/** Normalizes Cursor's "call-…\nfc_…" ids so they are safe as timeline keys. */
export function normalizeCursorToolCallId(callId: string): string {
  return callId.replace(/\s+/g, "_");
}

interface CursorToolCallParts {
  kind: string;
  args: JsonRecord;
  result: JsonRecord | null;
}

function splitToolCall(toolCall: unknown): CursorToolCallParts | null {
  if (!isRecord(toolCall)) {
    return null;
  }
  for (const [key, value] of Object.entries(toolCall)) {
    if (!key.endsWith(TOOL_CALL_SUFFIX) || !isRecord(value)) {
      continue;
    }
    const args = isRecord(value.args) ? value.args : {};
    const result = isRecord(value.result) ? value.result : null;
    return { kind: key.slice(0, -TOOL_CALL_SUFFIX.length), args, result };
  }
  return null;
}

interface ResolvedResult {
  status: "running" | "completed" | "failed";
  error: string | null;
  success: JsonRecord | null;
}

function resolveResult(
  result: JsonRecord | null,
  subtype: "started" | "completed",
): ResolvedResult {
  if (subtype === "started" || result === null) {
    return { status: "running", error: null, success: null };
  }
  if (isRecord(result.success)) {
    return { status: "completed", error: null, success: result.success };
  }
  if ("rejected" in result) {
    const reason = isRecord(result.rejected) ? readString(result.rejected, "reason") : undefined;
    return {
      status: "failed",
      error: reason ? `${CURSOR_REJECTED_TOOL_ERROR}: ${reason}` : CURSOR_REJECTED_TOOL_ERROR,
      success: null,
    };
  }
  for (const key of ["error", "failure", "failed"]) {
    if (key in result) {
      const payload = result[key];
      const message =
        (isRecord(payload)
          ? (readString(payload, "message") ?? readString(payload, "error"))
          : null) ??
        stringifyUnknown(payload) ??
        "Tool call failed";
      return { status: "failed", error: message, success: null };
    }
  }
  return { status: "completed", error: null, success: result };
}

function mapTodos(args: JsonRecord): AgentTaskItem[] | undefined {
  const todos = args.todos;
  if (!Array.isArray(todos)) {
    return undefined;
  }
  const items: AgentTaskItem[] = [];
  for (const todo of todos) {
    if (!isRecord(todo)) {
      continue;
    }
    const text = readString(todo, "content") ?? readString(todo, "text");
    if (!text) {
      continue;
    }
    const rawStatus = readString(todo, "status");
    const status =
      rawStatus === "completed" || rawStatus === "in_progress" || rawStatus === "pending"
        ? rawStatus
        : undefined;
    items.push({
      text,
      completed: status === "completed",
      ...(readString(todo, "id") ? { id: readString(todo, "id") } : {}),
      ...(status ? { status } : {}),
    });
  }
  return items;
}

type DetailMapper = (args: JsonRecord, success: JsonRecord | null) => ToolCallDetail;

function withOptional<T extends object>(base: T, extras: Record<string, unknown>): T {
  const defined = Object.fromEntries(
    Object.entries(extras).filter(([, value]) => value !== undefined),
  );
  return Object.assign({}, base, defined);
}

function mapShell(args: JsonRecord, success: JsonRecord | null): ToolCallDetail {
  const stdout = readString(success, "stdout") ?? readString(success, "output");
  const stderr = readString(success, "stderr");
  const output = [stdout, stderr].filter((part) => part && part.length > 0).join("\n");
  return withOptional(
    { type: "shell", command: readString(args, "command") ?? "" },
    {
      cwd: readString(args, "workingDirectory") || undefined,
      output: success ? output : undefined,
      exitCode: success ? (readNumber(success, "exitCode") ?? null) : undefined,
    },
  );
}

function mapEdit(args: JsonRecord, success: JsonRecord | null): ToolCallDetail {
  const diff = readString(success, "diffString");
  return withOptional(
    { type: "edit", filePath: readString(args, "path") ?? "" },
    {
      unifiedDiff: diff,
      newString: diff ? undefined : readString(args, "streamContent"),
    },
  );
}

function mapGlob(args: JsonRecord, success: JsonRecord | null): ToolCallDetail {
  const files = readStringArray(success, "files");
  return withOptional(
    { type: "search", toolName: "glob", query: readString(args, "globPattern") ?? "" },
    { filePaths: files, numFiles: files?.length },
  );
}

function mapSearch(
  toolName: "search" | "grep" | "web_search",
  queryKeys: string[],
  readContent: (success: JsonRecord | null) => string | undefined,
): DetailMapper {
  return (args, success) =>
    withOptional(
      {
        type: "search",
        toolName,
        query: queryKeys.map((key) => readString(args, key)).find(Boolean) ?? "",
      },
      { content: readContent(success) },
    );
}

const DETAIL_MAPPERS: Record<string, DetailMapper> = {
  shell: mapShell,
  read: (args, success) =>
    withOptional(
      { type: "read", filePath: readString(args, "path") ?? "" },
      { content: readString(success, "content") },
    ),
  edit: mapEdit,
  write: (args) =>
    withOptional(
      { type: "write", filePath: readString(args, "path") ?? "" },
      { content: readString(args, "contents") ?? readString(args, "fileText") },
    ),
  delete: (args) => ({ type: "plain_text", label: "Delete", text: readString(args, "path") ?? "" }),
  glob: mapGlob,
  grep: mapSearch(
    "grep",
    ["pattern"],
    (success) => readString(success, "output") ?? readString(success, "content"),
  ),
  ls: (args, success) => ({
    type: "plain_text",
    label: "List directory",
    text: [readString(args, "path"), stringifyUnknown(success)].filter(Boolean).join("\n"),
  }),
  semSearch: mapSearch("search", ["query"], stringifyUnknown),
  codebaseSearch: mapSearch("search", ["query"], stringifyUnknown),
  webSearch: mapSearch("web_search", ["query", "searchTerm"], stringifyUnknown),
  fetch: (args, success) =>
    withOptional(
      { type: "fetch", url: readString(args, "url") ?? "" },
      { result: readString(success, "content") ?? stringifyUnknown(success) },
    ),
  createPlan: (args) => ({ type: "plan", text: readString(args, "plan") ?? "" }),
  task: (args, success) =>
    withOptional(
      { type: "sub_agent", log: stringifyUnknown(success) ?? "" },
      { description: readString(args, "description") ?? readString(args, "prompt") },
    ),
};
DETAIL_MAPPERS.webFetch = DETAIL_MAPPERS.fetch!;

function mapDetail(parts: CursorToolCallParts, success: JsonRecord | null): ToolCallDetail {
  const mapper = DETAIL_MAPPERS[parts.kind];
  if (!mapper) {
    return { type: "unknown", input: parts.args, output: success ?? parts.result };
  }
  return mapper(parts.args, success);
}

function mapName(parts: CursorToolCallParts): string {
  if (parts.kind === "mcp") {
    const server =
      readString(parts.args, "providerIdentifier") ?? readString(parts.args, "server") ?? "mcp";
    const tool = readString(parts.args, "name") ?? readString(parts.args, "toolName") ?? "tool";
    return `${server}/${tool}`;
  }
  return parts.kind;
}

export function mapCursorToolCall(
  toolCall: unknown,
  subtype: "started" | "completed",
): CursorMappedToolCall {
  const parts = splitToolCall(toolCall);
  if (!parts) {
    return {
      name: "tool",
      detail: { type: "unknown", input: toolCall, output: null },
      status: subtype === "started" ? "running" : "completed",
      error: null,
    };
  }
  const resolved = resolveResult(parts.result, subtype);
  const todos =
    parts.kind === "todo" || parts.kind === "updateTodos" ? mapTodos(parts.args) : undefined;
  return {
    name: mapName(parts),
    detail: mapDetail(parts, resolved.success),
    status: resolved.status,
    error: resolved.error,
    ...(todos ? { todos } : {}),
  };
}

/**
 * Transcript `tool_use` blocks use Cursor's display names ("Shell", "Write", …)
 * and snake_case inputs; there is no result. Map them onto the same details.
 */
const TRANSCRIPT_DETAIL_MAPPERS: Record<string, (args: JsonRecord) => ToolCallDetail> = {
  Shell: (args) => ({ type: "shell", command: readString(args, "command") ?? "" }),
  Read: (args) => ({ type: "read", filePath: readString(args, "path") ?? "" }),
  Write: (args) =>
    withOptional(
      { type: "write", filePath: readString(args, "path") ?? "" },
      { content: readString(args, "contents") },
    ),
  Edit: (args) =>
    withOptional(
      { type: "edit", filePath: readString(args, "path") ?? "" },
      { oldString: readString(args, "old_string"), newString: readString(args, "new_string") },
    ),
  Delete: (args) => ({ type: "plain_text", label: "Delete", text: readString(args, "path") ?? "" }),
  Glob: (args) => ({
    type: "search",
    toolName: "glob",
    query: readString(args, "glob_pattern") ?? "",
  }),
  Grep: (args) => ({ type: "search", toolName: "grep", query: readString(args, "pattern") ?? "" }),
  WebSearch: (args) => ({
    type: "search",
    toolName: "web_search",
    query: readString(args, "query") ?? readString(args, "search_term") ?? "",
  }),
  WebFetch: (args) => ({ type: "fetch", url: readString(args, "url") ?? "" }),
  CreatePlan: (args) => ({ type: "plan", text: readString(args, "plan") ?? "" }),
};
TRANSCRIPT_DETAIL_MAPPERS.StrReplace = TRANSCRIPT_DETAIL_MAPPERS.Edit!;

export function mapCursorTranscriptToolUse(name: string, input: unknown): ToolCallDetail {
  const args = isRecord(input) ? input : {};
  const mapper = TRANSCRIPT_DETAIL_MAPPERS[name];
  return mapper ? mapper(args) : { type: "unknown", input: args, output: null };
}
