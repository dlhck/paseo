import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import {
  findCursorTranscriptPath,
  listCursorImportableSessions,
  mapCursorTranscript,
  stripCursorUserQueryWrapper,
} from "./history.js";

const CHAT_ID = "b57c875c-a61d-4eb9-90c7-c614440713f4";

const TRANSCRIPT = [
  JSON.stringify({
    role: "user",
    message: {
      content: [
        {
          type: "text",
          text: "<timestamp>Friday, Aug 21, 2026</timestamp>\n<user_query>\nCreate hello.txt\n</user_query>",
        },
      ],
    },
  }),
  JSON.stringify({
    role: "assistant",
    message: {
      content: [
        { type: "text", text: "Creating it." },
        { type: "tool_use", name: "Write", input: { path: "/repo/hello.txt", contents: "hi\n" } },
      ],
    },
  }),
  JSON.stringify({
    role: "assistant",
    message: { content: [{ type: "text", text: "done" }] },
  }),
  JSON.stringify({ type: "turn_ended", status: "success" }),
  "",
].join("\n");

function createCursorHome(): { homeDir: string; cleanup: () => void } {
  const homeDir = mkdtempSync(path.join(tmpdir(), "paseo-cursor-history-"));
  const transcriptDir = path.join(
    homeDir,
    ".cursor",
    "projects",
    "repo-slug",
    "agent-transcripts",
    CHAT_ID,
  );
  mkdirSync(transcriptDir, { recursive: true });
  writeFileSync(path.join(transcriptDir, `${CHAT_ID}.jsonl`), TRANSCRIPT);

  const chatDir = path.join(homeDir, ".cursor", "chats", "workspacehash", CHAT_ID);
  mkdirSync(chatDir, { recursive: true });
  writeFileSync(
    path.join(chatDir, "meta.json"),
    JSON.stringify({
      schemaVersion: 1,
      createdAtMs: 1_787_309_434_688,
      hasConversation: true,
      title: "Hello file",
      updatedAtMs: 1_787_309_446_933,
      cwd: "/repo",
    }),
  );
  const emptyChatDir = path.join(homeDir, ".cursor", "chats", "workspacehash", "empty-chat");
  mkdirSync(emptyChatDir, { recursive: true });
  writeFileSync(
    path.join(emptyChatDir, "meta.json"),
    JSON.stringify({ schemaVersion: 1, hasConversation: false, cwd: "/repo", updatedAtMs: 1 }),
  );
  return { homeDir, cleanup: () => rmSync(homeDir, { recursive: true, force: true }) };
}

describe("cursor history", () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) {
      cleanup();
    }
  });

  test("strips the timestamp and user_query wrapper", () => {
    expect(
      stripCursorUserQueryWrapper(
        "<timestamp>x</timestamp>\n<user_query>\nHi there\n</user_query>",
      ),
    ).toBe("Hi there");
    expect(stripCursorUserQueryWrapper("plain")).toBe("plain");
  });

  test("maps a transcript to timeline events", () => {
    const items = mapCursorTranscript("cursor", TRANSCRIPT).map((event) =>
      event.type === "timeline" ? event.item : null,
    );
    expect(items).toEqual([
      { type: "user_message", text: "Create hello.txt" },
      { type: "assistant_message", text: "Creating it.", messageId: "cursor-history-assistant-1" },
      {
        type: "tool_call",
        callId: "cursor-history-tool-1",
        name: "Write",
        status: "completed",
        detail: { type: "write", filePath: "/repo/hello.txt", content: "hi\n" },
        error: null,
      },
      { type: "assistant_message", text: "done", messageId: "cursor-history-assistant-2" },
    ]);
  });

  test("finds the transcript by chat id and lists importable chats", async () => {
    const home = createCursorHome();
    cleanups.push(home.cleanup);

    await expect(findCursorTranscriptPath(CHAT_ID, { homeDir: home.homeDir })).resolves.toBe(
      path.join(
        home.homeDir,
        ".cursor",
        "projects",
        "repo-slug",
        "agent-transcripts",
        CHAT_ID,
        `${CHAT_ID}.jsonl`,
      ),
    );
    await expect(findCursorTranscriptPath("missing", { homeDir: home.homeDir })).resolves.toBe(
      null,
    );

    const sessions = await listCursorImportableSessions({ homeDir: home.homeDir });
    expect(sessions).toEqual([
      {
        providerHandleId: CHAT_ID,
        cwd: "/repo",
        title: "Hello file",
        firstPromptPreview: "Create hello.txt",
        lastPromptPreview: "Create hello.txt",
        lastActivityAt: new Date(1_787_309_446_933),
      },
    ]);
    await expect(
      listCursorImportableSessions({ homeDir: home.homeDir, cwd: "/other" }),
    ).resolves.toEqual([]);
  });
});
