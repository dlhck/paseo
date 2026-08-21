import { describe, expect, test } from "vitest";

import { createTestLogger } from "../../../../test-utils/test-logger.js";
import type { AgentStreamEvent } from "../../agent-sdk-types.js";
import { CursorAgentClient, composeCursorFirstPrompt } from "./agent.js";
import type {
  CursorCommandInput,
  CursorModelRow,
  CursorRuntime,
  CursorTurnInput,
  CursorTurnProcess,
  CursorTurnProcessEvent,
} from "./runtime.js";
import type { CursorStreamEvent } from "./stream-types.js";

const SESSION_ID = "b57c875c-a61d-4eb9-90c7-c614440713f4";

class FakeTurnProcess implements CursorTurnProcess {
  readonly subscribers = new Set<(event: CursorTurnProcessEvent) => void>();
  terminated = false;

  onEvent(callback: (event: CursorTurnProcessEvent) => void): () => void {
    this.subscribers.add(callback);
    return () => {
      this.subscribers.delete(callback);
    };
  }

  async terminate(): Promise<void> {
    this.terminated = true;
    this.exit(null, "SIGTERM");
  }

  stream(event: CursorStreamEvent): void {
    for (const subscriber of this.subscribers) {
      subscriber({ type: "stream", event });
    }
  }

  exit(code: number | null, signal: NodeJS.Signals | null = null, stderr = ""): void {
    for (const subscriber of this.subscribers) {
      subscriber({ type: "exit", code, signal, stderr });
    }
  }
}

class FakeCursorRuntime implements CursorRuntime {
  readonly turns: CursorTurnInput[] = [];
  readonly processes: FakeTurnProcess[] = [];
  createChatCalls: CursorCommandInput[] = [];
  models: CursorModelRow[] = [
    { id: "auto", label: "Auto" },
    { id: "gpt-5.2", label: "GPT-5.2" },
  ];

  async startTurn(input: CursorTurnInput): Promise<CursorTurnProcess> {
    this.turns.push(input);
    const process = new FakeTurnProcess();
    this.processes.push(process);
    return process;
  }

  async createChat(input: CursorCommandInput): Promise<string> {
    this.createChatCalls.push(input);
    return SESSION_ID;
  }

  async listModels(): Promise<CursorModelRow[]> {
    return this.models;
  }
}

function createClient(runtime: FakeCursorRuntime): CursorAgentClient {
  return new CursorAgentClient({ logger: createTestLogger(), runtime });
}

function collect(session: { subscribe: (cb: (e: AgentStreamEvent) => void) => () => void }) {
  const events: AgentStreamEvent[] = [];
  session.subscribe((event) => events.push(event));
  return events;
}

function timelineItems(events: AgentStreamEvent[]) {
  return events.flatMap((event) => (event.type === "timeline" ? [event.item] : []));
}

describe("CursorAgentClient", () => {
  test("creates a chat up front and resumes it with the stored metadata", async () => {
    const runtime = new FakeCursorRuntime();
    const client = createClient(runtime);
    const session = await client.createSession(
      {
        provider: "cursor",
        cwd: "/repo",
        model: "gpt-5.2",
        modeId: "plan",
        systemPrompt: "Be terse.",
      },
      { env: { CURSOR_API_KEY: "k" } },
    );
    expect(session.id).toBe(SESSION_ID);
    expect(runtime.createChatCalls).toEqual([{ cwd: "/repo", env: { CURSOR_API_KEY: "k" } }]);

    const handle = session.describePersistence();
    expect(handle).toEqual({
      provider: "cursor",
      sessionId: SESSION_ID,
      nativeHandle: SESSION_ID,
      metadata: { cwd: "/repo", modeId: "plan", model: "gpt-5.2", systemPrompt: "Be terse." },
    });

    const resumed = await client.resumeSession(handle!);
    await expect(resumed.getRuntimeInfo()).resolves.toEqual({
      provider: "cursor",
      sessionId: SESSION_ID,
      model: "gpt-5.2",
      modeId: "plan",
    });
  });

  test("internal sessions skip create-chat and adopt the id from the init event", async () => {
    const runtime = new FakeCursorRuntime();
    const session = await createClient(runtime).createSession({
      provider: "cursor",
      cwd: "/repo",
      internal: true,
    });
    expect(session.id).toBeNull();
    expect(runtime.createChatCalls).toEqual([]);
    const events = collect(session);
    await session.startTurn("hi");
    runtime.processes[0]!.stream({ type: "system", subtype: "init", session_id: "new-chat" });
    expect(session.id).toBe("new-chat");
    expect(events).toContainEqual({
      type: "thread_started",
      sessionId: "new-chat",
      provider: "cursor",
    });
  });

  test("lists models from the CLI and static modes", async () => {
    const runtime = new FakeCursorRuntime();
    const catalog = await createClient(runtime).fetchCatalog({ scope: "global", force: false });
    expect(catalog.models).toEqual([
      { provider: "cursor", id: "auto", label: "Auto", isDefault: true },
      { provider: "cursor", id: "gpt-5.2", label: "GPT-5.2", isDefault: false },
    ]);
    expect(catalog.modes.map((mode) => mode.id)).toEqual([
      "plan",
      "ask",
      "default",
      "auto-review",
      "force",
    ]);
    expect(catalog.defaultModeId).toBe("default");
  });
});

describe("CursorAgentSession turns", () => {
  test("sends the system prompt with the first turn only", async () => {
    const runtime = new FakeCursorRuntime();
    const session = await createClient(runtime).createSession({
      provider: "cursor",
      cwd: "/repo",
      systemPrompt: "Be terse.",
      daemonAppendSystemPrompt: "Daemon rules.",
    });
    await session.startTurn("first");
    runtime.processes[0]!.stream({
      type: "result",
      subtype: "success",
      session_id: SESSION_ID,
      is_error: false,
    });
    await session.startTurn("second");

    expect(runtime.turns.map((turn) => turn.prompt)).toEqual([
      composeCursorFirstPrompt("Be terse.\n\nDaemon rules.", "first"),
      "second",
    ]);
    expect(runtime.turns[0]).toMatchObject({
      cwd: "/repo",
      sessionId: SESSION_ID,
      modeId: "default",
    });
  });

  test("streams reasoning, assistant text, tool calls, and usage", async () => {
    const runtime = new FakeCursorRuntime();
    const session = await createClient(runtime).createSession({ provider: "cursor", cwd: "/repo" });
    const events = collect(session);
    const { turnId } = await session.startTurn("Create hello.txt", { clientMessageId: "client-1" });
    const process = runtime.processes[0]!;

    process.stream({ type: "system", subtype: "init", session_id: SESSION_ID });
    process.stream({
      type: "thinking",
      subtype: "delta",
      session_id: SESSION_ID,
      text: "Thinking ",
    });
    process.stream({ type: "thinking", subtype: "delta", session_id: SESSION_ID, text: "more." });
    process.stream({ type: "thinking", subtype: "completed", session_id: SESSION_ID });
    process.stream({
      type: "assistant",
      session_id: SESSION_ID,
      message: { role: "assistant", content: [{ type: "text", text: "I'll " }] },
      timestamp_ms: 1,
    });
    process.stream({
      type: "assistant",
      session_id: SESSION_ID,
      message: { role: "assistant", content: [{ type: "text", text: "create it." }] },
      timestamp_ms: 2,
    });
    // Complete-block echo before the tool call, then the untagged final repeat.
    process.stream({
      type: "assistant",
      session_id: SESSION_ID,
      message: { role: "assistant", content: [{ type: "text", text: "I'll create it." }] },
      model_call_id: "mc-1",
      timestamp_ms: 3,
    });
    process.stream({
      type: "assistant",
      session_id: SESSION_ID,
      message: { role: "assistant", content: [{ type: "text", text: "I'll create it." }] },
    });
    process.stream({
      type: "tool_call",
      subtype: "started",
      call_id: "call-1\nfc_1",
      session_id: SESSION_ID,
      tool_call: { editToolCall: { args: { path: "/repo/hello.txt", streamContent: "hi\n" } } },
    });
    process.stream({
      type: "tool_call",
      subtype: "completed",
      call_id: "call-1\nfc_1",
      session_id: SESSION_ID,
      tool_call: {
        editToolCall: {
          args: { path: "/repo/hello.txt", streamContent: "hi\n" },
          result: { success: { diffString: "+hi" } },
        },
      },
    });
    process.stream({
      type: "assistant",
      session_id: SESSION_ID,
      message: { role: "assistant", content: [{ type: "text", text: "done" }] },
      timestamp_ms: 4,
    });
    process.stream({
      type: "assistant",
      session_id: SESSION_ID,
      message: { role: "assistant", content: [{ type: "text", text: "done" }] },
    });
    process.stream({
      type: "result",
      subtype: "success",
      session_id: SESSION_ID,
      is_error: false,
      result: "done",
      usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 80, cacheWriteTokens: 0 },
    });
    process.exit(0);

    expect(events[0]).toEqual({ type: "turn_started", provider: "cursor", turnId });
    expect(timelineItems(events)).toEqual([
      {
        type: "user_message",
        text: "Create hello.txt",
        messageId: "client-1",
        clientMessageId: "client-1",
      },
      { type: "reasoning", text: "Thinking " },
      { type: "reasoning", text: "more." },
      { type: "assistant_message", text: "I'll ", messageId: expect.any(String) },
      { type: "assistant_message", text: "create it.", messageId: expect.any(String) },
      {
        type: "tool_call",
        callId: "call-1_fc_1",
        name: "edit",
        status: "running",
        detail: { type: "edit", filePath: "/repo/hello.txt", newString: "hi\n" },
        error: null,
      },
      {
        type: "tool_call",
        callId: "call-1_fc_1",
        name: "edit",
        status: "completed",
        detail: { type: "edit", filePath: "/repo/hello.txt", unifiedDiff: "+hi" },
        error: null,
      },
      { type: "assistant_message", text: "done", messageId: expect.any(String) },
    ]);
    expect(events.at(-1)).toEqual({
      type: "turn_completed",
      provider: "cursor",
      turnId,
      usage: { inputTokens: 100, cachedInputTokens: 80, outputTokens: 20 },
    });
    expect(events.filter((event) => event.type === "turn_failed")).toEqual([]);
  });

  test("fails the turn when the process exits without a result", async () => {
    const runtime = new FakeCursorRuntime();
    const session = await createClient(runtime).createSession({ provider: "cursor", cwd: "/repo" });
    const events = collect(session);
    const { turnId } = await session.startTurn("hi");
    runtime.processes[0]!.exit(1, null, "Not logged in");
    expect(events.at(-1)).toEqual({
      type: "turn_failed",
      provider: "cursor",
      turnId,
      error: "Not logged in",
    });
    // The session accepts a new turn afterwards.
    await expect(session.startTurn("again")).resolves.toEqual({ turnId: expect.any(String) });
  });

  test("interrupt terminates the process and cancels the turn", async () => {
    const runtime = new FakeCursorRuntime();
    const session = await createClient(runtime).createSession({ provider: "cursor", cwd: "/repo" });
    const events = collect(session);
    const { turnId } = await session.startTurn("hi");
    await session.interrupt();
    expect(runtime.processes[0]!.terminated).toBe(true);
    expect(events.at(-1)).toEqual({
      type: "turn_canceled",
      provider: "cursor",
      turnId,
      reason: "Interrupted by user",
    });
  });

  test("mode and model changes apply to the next turn", async () => {
    const runtime = new FakeCursorRuntime();
    const session = await createClient(runtime).createSession({ provider: "cursor", cwd: "/repo" });
    const events = collect(session);
    await session.startTurn("one");
    await expect(session.setMode("force")).resolves.toEqual({
      type: "info",
      message: "Cursor applies the new mode to the next message.",
    });
    await session.setModel?.("gpt-5.2");
    runtime.processes[0]!.exit(0);
    await session.startTurn("two");

    expect(runtime.turns[1]).toMatchObject({ modeId: "force", model: "gpt-5.2" });
    expect(events.find((event) => event.type === "mode_changed")).toMatchObject({
      currentModeId: "force",
    });
    await expect(session.setMode("nope")).rejects.toThrow("Unknown Cursor mode 'nope'");
  });

  test("rejects overlapping turns", async () => {
    const runtime = new FakeCursorRuntime();
    const session = await createClient(runtime).createSession({ provider: "cursor", cwd: "/repo" });
    await session.startTurn("one");
    await expect(session.startTurn("two")).rejects.toThrow("already active");
  });
});
