import { describe, expect, test } from "vitest";

import {
  buildCursorTurnArgs,
  parseCursorCreateChatOutput,
  parseCursorModelList,
} from "./runtime.js";

describe("buildCursorTurnArgs", () => {
  test("builds a headless stream-json turn for a new chat", () => {
    expect(buildCursorTurnArgs({ cwd: "/repo", prompt: "hello" })).toEqual([
      "-p",
      "--output-format",
      "stream-json",
      "--stream-partial-output",
      "--trust",
      "--",
      "hello",
    ]);
  });

  test("resumes an existing chat with the selected model and mode flags", () => {
    expect(
      buildCursorTurnArgs({
        cwd: "/repo",
        prompt: "-not a flag",
        sessionId: "chat-1",
        modeId: "plan",
        model: "gpt-5.2",
      }),
    ).toEqual([
      "-p",
      "--output-format",
      "stream-json",
      "--stream-partial-output",
      "--trust",
      "--mode",
      "plan",
      "--model",
      "gpt-5.2",
      "--resume",
      "chat-1",
      "--",
      "-not a flag",
    ]);
  });

  test("maps the unattended mode to --force", () => {
    expect(buildCursorTurnArgs({ cwd: "/repo", prompt: "go", modeId: "force" })).toContain(
      "--force",
    );
  });

  test("rejects unknown modes", () => {
    expect(() => buildCursorTurnArgs({ cwd: "/repo", prompt: "go", modeId: "yolo" })).toThrow(
      "Unknown Cursor mode 'yolo'",
    );
  });
});

describe("parseCursorModelList", () => {
  test("parses id/label rows and strips the default marker", () => {
    const stdout = [
      "Available models",
      "",
      "auto - Auto (default)",
      "gpt-5.2 - GPT-5.2",
      "claude-opus-5-thinking-high - Claude Opus 5 1M Thinking",
      "",
    ].join("\n");
    expect(parseCursorModelList(stdout)).toEqual([
      { id: "auto", label: "Auto" },
      { id: "gpt-5.2", label: "GPT-5.2" },
      { id: "claude-opus-5-thinking-high", label: "Claude Opus 5 1M Thinking" },
    ]);
  });
});

describe("parseCursorCreateChatOutput", () => {
  test("returns the chat id", () => {
    expect(parseCursorCreateChatOutput("2875604d-cb72-4cf4-a87a-41fc8d709ab1\n")).toBe(
      "2875604d-cb72-4cf4-a87a-41fc8d709ab1",
    );
  });

  test("throws when no id is present", () => {
    expect(() => parseCursorCreateChatOutput("Not logged in")).toThrow("did not return a chat id");
  });
});
