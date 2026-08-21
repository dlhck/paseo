import { describe, expect, test } from "vitest";

import {
  CURSOR_REJECTED_TOOL_ERROR,
  mapCursorToolCall,
  mapCursorTranscriptToolUse,
  normalizeCursorToolCallId,
} from "./tool-call-mapper.js";

describe("mapCursorToolCall", () => {
  test("maps a started shell call to a running shell detail", () => {
    const mapped = mapCursorToolCall(
      { shellToolCall: { args: { command: "ls -la", workingDirectory: "" } } },
      "started",
    );
    expect(mapped).toEqual({
      name: "shell",
      status: "running",
      error: null,
      detail: { type: "shell", command: "ls -la" },
    });
  });

  test("maps a rejected shell call to a failed tool call", () => {
    const mapped = mapCursorToolCall(
      {
        shellToolCall: {
          args: { command: "touch x" },
          result: { rejected: { command: "touch x", reason: "", isReadonly: false } },
        },
      },
      "completed",
    );
    expect(mapped.status).toBe("failed");
    expect(mapped.error).toBe(CURSOR_REJECTED_TOOL_ERROR);
  });

  test("maps a completed edit to a unified diff", () => {
    const mapped = mapCursorToolCall(
      {
        editToolCall: {
          args: { path: "/repo/hello.txt", streamContent: "hi\n" },
          result: {
            success: { path: "/repo/hello.txt", linesAdded: 1, diffString: "--- a\n+++ b\n+hi" },
          },
        },
      },
      "completed",
    );
    expect(mapped).toEqual({
      name: "edit",
      status: "completed",
      error: null,
      detail: { type: "edit", filePath: "/repo/hello.txt", unifiedDiff: "--- a\n+++ b\n+hi" },
    });
  });

  test("maps read, glob, and plan calls", () => {
    expect(
      mapCursorToolCall(
        { readToolCall: { args: { path: "/repo/a.ts" }, result: { success: { content: "x" } } } },
        "completed",
      ).detail,
    ).toEqual({ type: "read", filePath: "/repo/a.ts", content: "x" });
    expect(
      mapCursorToolCall(
        {
          globToolCall: {
            args: { globPattern: "*", targetDirectory: "/repo" },
            result: { success: { files: ["a.ts", "b.ts"] } },
          },
        },
        "completed",
      ).detail,
    ).toEqual({
      type: "search",
      toolName: "glob",
      query: "*",
      filePaths: ["a.ts", "b.ts"],
      numFiles: 2,
    });
    expect(
      mapCursorToolCall({ createPlanToolCall: { args: { plan: "# Plan", todos: [] } } }, "started")
        .detail,
    ).toEqual({ type: "plan", text: "# Plan" });
  });

  test("maps todo calls to task items", () => {
    const mapped = mapCursorToolCall(
      {
        todoToolCall: {
          args: {
            todos: [
              { id: "a", content: "First", status: "completed" },
              { id: "b", content: "Second", status: "in_progress" },
            ],
          },
          result: { success: {} },
        },
      },
      "completed",
    );
    expect(mapped.todos).toEqual([
      { id: "a", text: "First", completed: true, status: "completed" },
      { id: "b", text: "Second", completed: false, status: "in_progress" },
    ]);
  });

  test("keeps unknown tool kinds with their raw payload", () => {
    const mapped = mapCursorToolCall(
      { fooBarToolCall: { args: { x: 1 }, result: { success: { y: 2 } } } },
      "completed",
    );
    expect(mapped).toEqual({
      name: "fooBar",
      status: "completed",
      error: null,
      detail: { type: "unknown", input: { x: 1 }, output: { y: 2 } },
    });
  });
});

describe("mapCursorTranscriptToolUse", () => {
  test("maps transcript display names onto the same details", () => {
    expect(mapCursorTranscriptToolUse("Shell", { command: "ls" })).toEqual({
      type: "shell",
      command: "ls",
    });
    expect(mapCursorTranscriptToolUse("Write", { path: "/r/a", contents: "x" })).toEqual({
      type: "write",
      filePath: "/r/a",
      content: "x",
    });
    expect(mapCursorTranscriptToolUse("Glob", { glob_pattern: "*.ts" })).toEqual({
      type: "search",
      toolName: "glob",
      query: "*.ts",
    });
  });
});

describe("normalizeCursorToolCallId", () => {
  test("replaces the embedded newline Cursor puts in call ids", () => {
    expect(normalizeCursorToolCallId("call-1\nfc_2")).toBe("call-1_fc_2");
  });
});
