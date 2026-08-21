import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import type {
  AgentStreamEvent,
  ImportableProviderSession,
  ListImportableSessionsOptions,
} from "../../agent-sdk-types.js";
import { createRealpathAwarePathMatcher } from "../../../../utils/path.js";
import { mapCursorTranscriptToolUse } from "./tool-call-mapper.js";

/**
 * cursor-agent keeps two stores under ~/.cursor:
 * - projects/<cwd-slug>/agent-transcripts/<chatId>/<chatId>.jsonl: the
 *   conversation (user/assistant rows plus `turn_ended` markers, no tool results).
 * - chats/<workspace-hash>/<chatId>/meta.json: cwd, title, timestamps.
 * The slug derivation is Cursor-internal, so transcripts are located by chat id.
 */

const CURSOR_DIR_NAME = ".cursor";
const PROJECTS_DIR_NAME = "projects";
const TRANSCRIPTS_DIR_NAME = "agent-transcripts";
const CHATS_DIR_NAME = "chats";
const META_FILE_NAME = "meta.json";
const PREVIEW_LIMIT = 200;
const USER_QUERY_PATTERN = /<user_query>\s*([\s\S]*?)\s*<\/user_query>/;

export interface CursorHistoryOptions {
  homeDir?: string;
}

export function resolveCursorHomeDir(options: CursorHistoryOptions = {}): string {
  const configured = process.env.CURSOR_CONFIG_DIR;
  if (configured?.trim()) {
    return configured;
  }
  return path.join(options.homeDir ?? homedir(), CURSOR_DIR_NAME);
}

export async function findCursorTranscriptPath(
  sessionId: string,
  options: CursorHistoryOptions = {},
): Promise<string | null> {
  const projectsDir = path.join(resolveCursorHomeDir(options), PROJECTS_DIR_NAME);
  const projects = await readDirectoryNames(projectsDir);
  for (const project of projects) {
    const candidate = path.join(
      projectsDir,
      project,
      TRANSCRIPTS_DIR_NAME,
      sessionId,
      `${sessionId}.jsonl`,
    );
    if (await fileExists(candidate)) {
      return candidate;
    }
  }
  return null;
}

/** Cursor wraps prompts in `<timestamp>…</timestamp>\n<user_query>…</user_query>`. */
export function stripCursorUserQueryWrapper(text: string): string {
  const match = USER_QUERY_PATTERN.exec(text);
  return match?.[1] ?? text.trim();
}

interface TranscriptContentBlock {
  type?: unknown;
  text?: unknown;
  name?: unknown;
  input?: unknown;
}

interface TranscriptRow {
  role?: unknown;
  type?: unknown;
  message?: { content?: unknown };
}

function parseTranscriptRows(content: string): TranscriptRow[] {
  const rows: TranscriptRow[] = [];
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "object" && parsed !== null) {
        rows.push(parsed as TranscriptRow);
      }
    } catch {
      // Partial trailing line from a live write; skip it.
    }
  }
  return rows;
}

function contentBlocks(row: TranscriptRow): TranscriptContentBlock[] {
  const content = row.message?.content;
  return Array.isArray(content) ? (content as TranscriptContentBlock[]) : [];
}

function blockText(block: TranscriptContentBlock): string | null {
  return block.type === "text" && typeof block.text === "string" ? block.text : null;
}

export function mapCursorTranscript(provider: string, content: string): AgentStreamEvent[] {
  const events: AgentStreamEvent[] = [];
  let assistantIndex = 0;
  let toolIndex = 0;
  for (const row of parseTranscriptRows(content)) {
    if (row.role === "user") {
      const text = contentBlocks(row)
        .map(blockText)
        .filter((value): value is string => value !== null)
        .map(stripCursorUserQueryWrapper)
        .join("\n\n");
      if (text) {
        events.push({ type: "timeline", provider, item: { type: "user_message", text } });
      }
      continue;
    }
    if (row.role !== "assistant") {
      continue;
    }
    assistantIndex += 1;
    const messageId = `${provider}-history-assistant-${assistantIndex}`;
    for (const block of contentBlocks(row)) {
      const text = blockText(block);
      if (text) {
        events.push({
          type: "timeline",
          provider,
          item: { type: "assistant_message", text, messageId },
        });
        continue;
      }
      if (block.type === "tool_use" && typeof block.name === "string") {
        toolIndex += 1;
        events.push({
          type: "timeline",
          provider,
          item: {
            type: "tool_call",
            callId: `${provider}-history-tool-${toolIndex}`,
            name: block.name,
            status: "completed",
            detail: mapCursorTranscriptToolUse(block.name, block.input),
            error: null,
          },
        });
      }
    }
  }
  return events;
}

export async function* streamCursorHistory(
  provider: string,
  sessionId: string,
  options: CursorHistoryOptions = {},
): AsyncGenerator<AgentStreamEvent> {
  const transcriptPath = await findCursorTranscriptPath(sessionId, options);
  if (!transcriptPath) {
    return;
  }
  const content = await readFile(transcriptPath, "utf8");
  for (const event of mapCursorTranscript(provider, content)) {
    yield event;
  }
}

interface CursorChatMeta {
  cwd?: unknown;
  title?: unknown;
  hasConversation?: unknown;
  createdAtMs?: unknown;
  updatedAtMs?: unknown;
}

interface CursorChatDescriptor {
  chatId: string;
  cwd: string;
  title: string | null;
  lastActivityAt: Date;
}

async function readChatDescriptor(
  chatsDir: string,
  workspaceHash: string,
  chatId: string,
): Promise<CursorChatDescriptor | null> {
  const metaPath = path.join(chatsDir, workspaceHash, chatId, META_FILE_NAME);
  let meta: CursorChatMeta;
  try {
    meta = JSON.parse(await readFile(metaPath, "utf8")) as CursorChatMeta;
  } catch {
    return null;
  }
  if (meta.hasConversation !== true || typeof meta.cwd !== "string" || !meta.cwd) {
    return null;
  }
  const updatedAt = [meta.updatedAtMs, meta.createdAtMs].find(
    (value): value is number => typeof value === "number",
  );
  if (updatedAt === undefined) {
    return null;
  }
  return {
    chatId,
    cwd: meta.cwd,
    title: typeof meta.title === "string" && meta.title ? meta.title : null,
    lastActivityAt: new Date(updatedAt),
  };
}

async function readPromptPreviews(
  chatId: string,
  options: CursorHistoryOptions,
): Promise<{ first: string | null; last: string | null }> {
  const transcriptPath = await findCursorTranscriptPath(chatId, options);
  if (!transcriptPath) {
    return { first: null, last: null };
  }
  const prompts: string[] = [];
  for (const row of parseTranscriptRows(await readFile(transcriptPath, "utf8"))) {
    if (row.role !== "user") {
      continue;
    }
    const text = contentBlocks(row)
      .map(blockText)
      .filter((value): value is string => value !== null)
      .map(stripCursorUserQueryWrapper)
      .join(" ")
      .trim();
    if (text) {
      prompts.push(text.slice(0, PREVIEW_LIMIT));
    }
  }
  return { first: prompts[0] ?? null, last: prompts.at(-1) ?? null };
}

export async function listCursorImportableSessions(
  options: ListImportableSessionsOptions & CursorHistoryOptions = {},
): Promise<ImportableProviderSession[]> {
  const chatsDir = path.join(resolveCursorHomeDir(options), CHATS_DIR_NAME);
  const matchesCwd = options.cwd ? createRealpathAwarePathMatcher(options.cwd) : null;
  const limit = options.limit ?? 20;

  const descriptors: CursorChatDescriptor[] = [];
  for (const workspaceHash of await readDirectoryNames(chatsDir)) {
    for (const chatId of await readDirectoryNames(path.join(chatsDir, workspaceHash))) {
      const descriptor = await readChatDescriptor(chatsDir, workspaceHash, chatId);
      if (!descriptor) {
        continue;
      }
      if (matchesCwd && !matchesCwd(descriptor.cwd)) {
        continue;
      }
      descriptors.push(descriptor);
    }
  }
  descriptors.sort((left, right) => right.lastActivityAt.getTime() - left.lastActivityAt.getTime());

  const sessions: ImportableProviderSession[] = [];
  for (const descriptor of descriptors.slice(0, limit)) {
    const previews = await readPromptPreviews(descriptor.chatId, options);
    sessions.push({
      providerHandleId: descriptor.chatId,
      cwd: descriptor.cwd,
      title: descriptor.title,
      firstPromptPreview: previews.first,
      lastPromptPreview: previews.last,
      lastActivityAt: descriptor.lastActivityAt,
    });
  }
  return sessions;
}

async function readDirectoryNames(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}
