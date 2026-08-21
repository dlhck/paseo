import type { CursorStreamEvent } from "./stream-types.js";

/**
 * Paseo mode id -> cursor-agent flags. Print mode has no interactive approval
 * prompt: the CLI runs tools its permission config allows and rejects the rest,
 * so `default` means "Cursor's own policy", `force` is the unattended mode.
 */
export const CURSOR_MODE_FLAGS: Record<string, string[]> = {
  default: [],
  "auto-review": ["--auto-review"],
  force: ["--force"],
  plan: ["--mode", "plan"],
  ask: ["--mode", "ask"],
};

export const CURSOR_DEFAULT_MODE_ID = "default";

export interface CursorTurnInput {
  cwd: string;
  prompt: string;
  /** Existing chat id to continue. Omit to let the CLI create a new chat. */
  sessionId?: string | null;
  modeId?: string;
  model?: string | null;
  env?: Record<string, string>;
}

export type CursorTurnProcessEvent =
  | { type: "stream"; event: CursorStreamEvent }
  | { type: "exit"; code: number | null; signal: NodeJS.Signals | null; stderr: string };

export interface CursorTurnProcess {
  onEvent(callback: (event: CursorTurnProcessEvent) => void): () => void;
  terminate(): Promise<void>;
}

export interface CursorCommandInput {
  cwd: string;
  env?: Record<string, string>;
  signal?: AbortSignal;
}

export interface CursorModelRow {
  id: string;
  label: string;
}

export interface CursorRuntime {
  startTurn(input: CursorTurnInput): Promise<CursorTurnProcess>;
  createChat(input: CursorCommandInput): Promise<string>;
  listModels(input: CursorCommandInput): Promise<CursorModelRow[]>;
}

export function resolveCursorModeFlags(modeId: string | undefined): string[] {
  const flags = CURSOR_MODE_FLAGS[modeId ?? CURSOR_DEFAULT_MODE_ID];
  if (!flags) {
    throw new Error(`Unknown Cursor mode '${modeId}'`);
  }
  return flags;
}

export function buildCursorTurnArgs(input: CursorTurnInput): string[] {
  const args = [
    "-p",
    "--output-format",
    "stream-json",
    "--stream-partial-output",
    "--trust",
    ...resolveCursorModeFlags(input.modeId),
  ];
  if (input.model) {
    args.push("--model", input.model);
  }
  if (input.sessionId) {
    args.push("--resume", input.sessionId);
  }
  args.push("--", input.prompt);
  return args;
}

const MODEL_LINE_PATTERN = /^(\S+)\s+-\s+(.+?)\s*$/;

/** Parses `cursor-agent models` output: one `id - Label` row per line. */
export function parseCursorModelList(stdout: string): CursorModelRow[] {
  const rows: CursorModelRow[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = MODEL_LINE_PATTERN.exec(line.trim());
    if (!match) {
      continue;
    }
    const id = match[1];
    const label = match[2];
    if (!id || !label) {
      continue;
    }
    rows.push({ id, label: label.replace(/\s*\(default\)\s*$/, "") });
  }
  return rows;
}

const CHAT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Parses `cursor-agent create-chat` output: the new chat id on its own line. */
export function parseCursorCreateChatOutput(stdout: string): string {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const chatId = lines.toReversed().find((line) => CHAT_ID_PATTERN.test(line));
  if (!chatId) {
    throw new Error(`cursor-agent create-chat did not return a chat id: ${stdout.trim()}`);
  }
  return chatId;
}
