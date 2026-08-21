/**
 * Event shapes emitted by `cursor-agent -p --output-format stream-json`.
 *
 * Observed contract (cursor-agent 2026.08.x):
 * - `system/init` opens every turn and carries the chat id in `session_id`.
 * - `assistant` events with `timestamp_ms` are streaming partials; the event
 *   without `timestamp_ms` repeats the complete message once the model is done.
 * - `tool_call` payloads wrap one `<kind>ToolCall` object holding `args` and,
 *   once completed, a `result` with `success`, `rejected`, or an error shape.
 * - `interaction_query` pairs are answered by the CLI itself in print mode.
 * - `result` closes the turn; the process exits right after it.
 */

export interface CursorContentTextBlock {
  type: "text";
  text: string;
}

export interface CursorContentBlock {
  type: string;
  text?: string;
  [key: string]: unknown;
}

export interface CursorStreamInitEvent {
  type: "system";
  subtype: "init";
  session_id: string;
  model?: string;
  cwd?: string;
  permissionMode?: string;
}

export interface CursorStreamUserEvent {
  type: "user";
  session_id: string;
  message: { role: "user"; content: CursorContentBlock[] };
}

export interface CursorStreamAssistantEvent {
  type: "assistant";
  session_id: string;
  message: { role: "assistant"; content: CursorContentBlock[] };
  model_call_id?: string;
  timestamp_ms?: number;
}

export interface CursorStreamThinkingEvent {
  type: "thinking";
  subtype: "delta" | "completed";
  session_id: string;
  text?: string;
  timestamp_ms?: number;
}

export interface CursorStreamToolCallEvent {
  type: "tool_call";
  subtype: "started" | "completed";
  call_id: string;
  tool_call: Record<string, unknown>;
  session_id: string;
  model_call_id?: string;
  timestamp_ms?: number;
}

export interface CursorStreamInteractionQueryEvent {
  type: "interaction_query";
  subtype: "request" | "response";
  query_type: string;
  session_id: string;
  [key: string]: unknown;
}

export interface CursorStreamUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export interface CursorStreamResultEvent {
  type: "result";
  subtype: string;
  session_id: string;
  is_error: boolean;
  result?: string;
  error?: string;
  duration_ms?: number;
  request_id?: string;
  usage?: CursorStreamUsage;
}

export interface CursorStreamUnknownEvent {
  type: string;
  [key: string]: unknown;
}

export type CursorStreamEvent =
  | CursorStreamInitEvent
  | CursorStreamUserEvent
  | CursorStreamAssistantEvent
  | CursorStreamThinkingEvent
  | CursorStreamToolCallEvent
  | CursorStreamInteractionQueryEvent
  | CursorStreamResultEvent
  | CursorStreamUnknownEvent;

export function parseCursorStreamLine(line: string): CursorStreamEvent | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const type = Reflect.get(parsed, "type");
  if (typeof type !== "string") {
    return null;
  }
  return parsed as CursorStreamEvent;
}

export function getCursorContentText(content: CursorContentBlock[] | undefined): string {
  if (!content) {
    return "";
  }
  return content
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text as string)
    .join("");
}
