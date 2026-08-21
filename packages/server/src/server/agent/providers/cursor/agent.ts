import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import type { Logger } from "pino";

import { getAgentProviderDefinition } from "@getpaseo/protocol/provider-manifest";
import type {
  AgentCapabilityFlags,
  AgentClient,
  AgentLaunchContext,
  AgentMode,
  AgentModelDefinition,
  AgentPermissionRequest,
  AgentPermissionResponse,
  AgentPersistenceHandle,
  AgentPromptInput,
  AgentProvider,
  AgentProviderNotice,
  AgentRunOptions,
  AgentRunResult,
  AgentRuntimeInfo,
  AgentSession,
  AgentSessionConfig,
  AgentStreamEvent,
  AgentTimelineItem,
  AgentUsage,
  FetchCatalogOptions,
  ImportableProviderSession,
  ImportProviderSessionContext,
  ImportProviderSessionInput,
  ListImportableSessionsOptions,
  ProviderCatalog,
  ProviderRefreshContext,
} from "../../agent-sdk-types.js";
import type { ProviderRuntimeSettings } from "../../provider-launch-config.js";
import { renderPromptAttachmentAsText } from "../../prompt-attachments.js";
import { runProviderRefreshActivity } from "../../provider-refresh-deadline.js";
import { importSessionFromPersistence } from "../../provider-session-import.js";
import { composeSystemPromptParts } from "../../system-prompt.js";
import {
  buildBinaryDiagnosticRows,
  buildCommandResolutionDiagnosticRows,
  formatProviderDiagnostic,
  formatProviderDiagnosticError,
  toDiagnosticErrorMessage,
} from "../diagnostic-utils.js";
import { materializeProviderImage } from "../provider-image-output.js";
import { runProviderTurn } from "../provider-runner.js";
import { CursorCliRuntime } from "./cli-runtime.js";
import {
  listCursorImportableSessions,
  resolveCursorHomeDir,
  streamCursorHistory,
} from "./history.js";
import {
  CURSOR_DEFAULT_MODE_ID,
  CURSOR_MODE_FLAGS,
  type CursorRuntime,
  type CursorTurnProcess,
} from "./runtime.js";
import {
  getCursorContentText,
  type CursorStreamAssistantEvent,
  type CursorStreamEvent,
  type CursorStreamResultEvent,
  type CursorStreamToolCallEvent,
} from "./stream-types.js";
import { mapCursorToolCall, normalizeCursorToolCallId } from "./tool-call-mapper.js";

export const CURSOR_PROVIDER = "cursor";
const CURSOR_DEFAULT_MODEL_ID = "auto";

const CURSOR_CAPABILITIES: AgentCapabilityFlags = {
  supportsStreaming: true,
  supportsSessionPersistence: true,
  supportsSessionListing: true,
  supportsDynamicModes: false,
  // Print mode has no per-run MCP config flag; Cursor only reads its own
  // ~/.cursor/mcp.json and <cwd>/.cursor/mcp.json, so Paseo cannot inject servers.
  supportsMcpServers: false,
  supportsReasoningStream: true,
  supportsToolInvocations: true,
};

export function getCursorModes(): AgentMode[] {
  return getAgentProviderDefinition(CURSOR_PROVIDER).modes;
}

interface CursorPersistenceMetadata {
  cwd?: string;
  model?: string;
  modeId?: string;
  systemPrompt?: string;
}

function parsePersistenceMetadata(metadata: unknown): CursorPersistenceMetadata {
  if (typeof metadata !== "object" || metadata === null) {
    return {};
  }
  const record = metadata as Record<string, unknown>;
  const pick = (key: string): string | undefined =>
    typeof record[key] === "string" ? (record[key] as string) : undefined;
  return {
    cwd: pick("cwd"),
    model: pick("model"),
    modeId: pick("modeId"),
    systemPrompt: pick("systemPrompt"),
  };
}

function renderImageHint(image: { data: string; mimeType: string }): string {
  try {
    const materialized = materializeProviderImage({ data: image.data, mimeType: image.mimeType });
    return `[Image available at: ${materialized.path}]`;
  } catch (error) {
    return `[Image attachment omitted: failed to write local file (${toDiagnosticErrorMessage(error)})]`;
  }
}

/** cursor-agent print mode accepts text only; images become local file hints. */
export function convertCursorPrompt(prompt: AgentPromptInput): string {
  if (typeof prompt === "string") {
    return prompt;
  }
  const parts: string[] = [];
  for (const block of prompt) {
    if (block.type === "text") {
      parts.push(block.text);
    } else if (block.type === "image") {
      parts.push(renderImageHint(block));
    } else {
      parts.push(renderPromptAttachmentAsText(block));
    }
  }
  return parts.join("\n\n");
}

/**
 * cursor-agent has no system-prompt flag. Paseo's instructions ride along with
 * the first prompt of a new chat; the chat keeps them server-side afterwards.
 */
export function composeCursorFirstPrompt(systemPrompt: string | undefined, text: string): string {
  if (!systemPrompt) {
    return text;
  }
  return `<system_instructions>\n${systemPrompt}\n</system_instructions>\n\n${text}`;
}

function mapUsage(result: CursorStreamResultEvent): AgentUsage | undefined {
  const usage = result.usage;
  if (!usage) {
    return undefined;
  }
  return {
    ...(typeof usage.inputTokens === "number" ? { inputTokens: usage.inputTokens } : {}),
    ...(typeof usage.cacheReadTokens === "number"
      ? { cachedInputTokens: usage.cacheReadTokens }
      : {}),
    ...(typeof usage.outputTokens === "number" ? { outputTokens: usage.outputTokens } : {}),
  };
}

interface ActiveTurn {
  turnId: string;
  process: CursorTurnProcess;
  unsubscribe: () => void;
  clientMessageId: string | null;
  interrupted: boolean;
  settled: boolean;
  assistantMessageId: string | null;
  assistantStreamedText: string;
  lastCompletedAssistantText: string | null;
}

interface CursorAgentSessionOptions {
  runtime: CursorRuntime;
  logger: Logger;
  config: AgentSessionConfig;
  sessionId: string | null;
  /** True for freshly created chats that still need Paseo's system prompt. */
  systemPromptPending: boolean;
  launchEnv?: Record<string, string>;
  homeDir?: string;
}

export class CursorAgentSession implements AgentSession {
  readonly provider: AgentProvider = CURSOR_PROVIDER;
  readonly capabilities = CURSOR_CAPABILITIES;

  private readonly subscribers = new Set<(event: AgentStreamEvent) => void>();
  private readonly runtime: CursorRuntime;
  private readonly logger: Logger;
  private readonly config: AgentSessionConfig;
  private readonly launchEnv?: Record<string, string>;
  private readonly homeDir?: string;
  private sessionId: string | null;
  private systemPromptPending: boolean;
  private modeId: string;
  private model: string | null;
  private activeTurn: ActiveTurn | null = null;
  private closed = false;

  constructor(options: CursorAgentSessionOptions) {
    this.runtime = options.runtime;
    this.logger = options.logger;
    this.config = options.config;
    this.sessionId = options.sessionId;
    this.systemPromptPending = options.systemPromptPending;
    this.launchEnv = options.launchEnv;
    this.homeDir = options.homeDir;
    this.modeId = options.config.modeId ?? CURSOR_DEFAULT_MODE_ID;
    if (!(this.modeId in CURSOR_MODE_FLAGS)) {
      throw new Error(`Unknown Cursor mode '${this.modeId}'`);
    }
    this.model = options.config.model ?? null;
  }

  get id(): string | null {
    return this.sessionId;
  }

  async run(prompt: AgentPromptInput, options?: AgentRunOptions): Promise<AgentRunResult> {
    return runProviderTurn({
      prompt,
      runOptions: options,
      startTurn: (p, o) => this.startTurn(p, o),
      subscribe: (callback) => this.subscribe(callback),
      getSessionId: () => this.sessionId ?? "",
      reduceFinalText: ({ current, item }) =>
        item.type === "assistant_message" ? `${current}${item.text}` : current,
    });
  }

  async startTurn(
    prompt: AgentPromptInput,
    options?: AgentRunOptions,
  ): Promise<{ turnId: string }> {
    if (this.closed) {
      throw new Error("Cursor session is closed");
    }
    if (this.activeTurn) {
      throw new Error("A Cursor turn is already active");
    }
    const text = convertCursorPrompt(prompt);
    const systemPrompt = this.systemPromptPending
      ? composeSystemPromptParts(this.config.systemPrompt, this.config.daemonAppendSystemPrompt)
      : undefined;
    const promptText = composeCursorFirstPrompt(systemPrompt, text);
    const turnId = randomUUID();

    const process = await this.runtime.startTurn({
      cwd: this.config.cwd,
      prompt: promptText,
      sessionId: this.sessionId,
      modeId: this.modeId,
      model: this.model,
      env: this.launchEnv,
    });
    this.systemPromptPending = false;

    const turn: ActiveTurn = {
      turnId,
      process,
      unsubscribe: () => undefined,
      clientMessageId: options?.clientMessageId ?? null,
      interrupted: false,
      settled: false,
      assistantMessageId: null,
      assistantStreamedText: "",
      lastCompletedAssistantText: null,
    };
    turn.unsubscribe = process.onEvent((event) => {
      if (event.type === "stream") {
        this.handleStreamEvent(turn, event.event);
        return;
      }
      this.handleExit(turn, event.code, event.stderr);
    });
    this.activeTurn = turn;

    this.emit({ type: "turn_started", provider: this.provider, turnId });
    this.emit({
      type: "timeline",
      provider: this.provider,
      turnId,
      item: {
        type: "user_message",
        text,
        ...(turn.clientMessageId
          ? { messageId: turn.clientMessageId, clientMessageId: turn.clientMessageId }
          : {}),
      },
    });
    return { turnId };
  }

  subscribe(callback: (event: AgentStreamEvent) => void): () => void {
    this.subscribers.add(callback);
    return () => {
      this.subscribers.delete(callback);
    };
  }

  async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
    if (!this.sessionId) {
      return;
    }
    yield* streamCursorHistory(this.provider, this.sessionId, { homeDir: this.homeDir });
  }

  async getRuntimeInfo(): Promise<AgentRuntimeInfo> {
    return {
      provider: this.provider,
      sessionId: this.sessionId,
      model: this.model,
      modeId: this.modeId,
    };
  }

  async getAvailableModes(): Promise<AgentMode[]> {
    return getCursorModes();
  }

  async getCurrentMode(): Promise<string | null> {
    return this.modeId;
  }

  async setMode(modeId: string): Promise<void | AgentProviderNotice> {
    if (!(modeId in CURSOR_MODE_FLAGS)) {
      throw new Error(`Unknown Cursor mode '${modeId}'`);
    }
    this.modeId = modeId;
    this.emit({
      type: "mode_changed",
      provider: this.provider,
      currentModeId: modeId,
      availableModes: getCursorModes(),
    });
    if (this.activeTurn) {
      return { type: "info", message: "Cursor applies the new mode to the next message." };
    }
  }

  async setModel(modelId: string | null): Promise<void> {
    this.model = modelId;
    this.emit({
      type: "model_changed",
      provider: this.provider,
      runtimeInfo: await this.getRuntimeInfo(),
    });
  }

  getPendingPermissions(): AgentPermissionRequest[] {
    return [];
  }

  async respondToPermission(requestId: string, _response: AgentPermissionResponse): Promise<void> {
    throw new Error(`No pending permission request with id '${requestId}'`);
  }

  describePersistence(): AgentPersistenceHandle | null {
    if (!this.sessionId) {
      return null;
    }
    return {
      provider: this.provider,
      sessionId: this.sessionId,
      nativeHandle: this.sessionId,
      metadata: {
        cwd: this.config.cwd,
        modeId: this.modeId,
        ...(this.model ? { model: this.model } : {}),
        ...(this.config.systemPrompt ? { systemPrompt: this.config.systemPrompt } : {}),
      },
    };
  }

  async interrupt(): Promise<void> {
    const turn = this.activeTurn;
    if (!turn) {
      return;
    }
    turn.interrupted = true;
    await turn.process.terminate();
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.interrupt();
  }

  private handleStreamEvent(turn: ActiveTurn, event: CursorStreamEvent): void {
    if (turn.settled) {
      return;
    }
    switch (event.type) {
      case "system": {
        const sessionId = Reflect.get(event, "session_id");
        if (typeof sessionId === "string" && sessionId && this.sessionId !== sessionId) {
          this.sessionId = sessionId;
          this.emit({ type: "thread_started", sessionId, provider: this.provider });
        }
        return;
      }
      case "thinking": {
        const text = Reflect.get(event, "text");
        if (Reflect.get(event, "subtype") === "delta" && typeof text === "string" && text) {
          this.emitTimeline(turn, { type: "reasoning", text });
        }
        return;
      }
      case "assistant":
        this.handleAssistantEvent(turn, event as CursorStreamAssistantEvent);
        return;
      case "tool_call":
        this.handleToolCallEvent(turn, event as CursorStreamToolCallEvent);
        return;
      case "result":
        this.handleResultEvent(turn, event as CursorStreamResultEvent);
        return;
      default:
        // user echo, interaction_query (auto-answered by the CLI), unknown kinds.
        return;
    }
  }

  /**
   * Three assistant event shapes arrive per message: per-token deltas
   * (`timestamp_ms` only), a complete-block echo tagged `model_call_id` that
   * precedes tool calls, and a final untagged repeat of the whole text. Deltas
   * stream through; the two complete-block shapes only fill in what streaming
   * missed, and a repeat of the last completed block is dropped.
   */
  private handleAssistantEvent(turn: ActiveTurn, event: CursorStreamAssistantEvent): void {
    const text = getCursorContentText(event.message?.content);
    if (!text) {
      return;
    }
    const isDelta = typeof event.timestamp_ms === "number" && !event.model_call_id;
    if (isDelta) {
      turn.assistantMessageId ??= randomUUID();
      turn.assistantStreamedText += text;
      this.emitTimeline(turn, {
        type: "assistant_message",
        text,
        messageId: turn.assistantMessageId,
      });
      return;
    }
    const streamed = turn.assistantStreamedText;
    if (streamed === "" && text === turn.lastCompletedAssistantText) {
      return;
    }
    if (text !== streamed) {
      const continues = text.startsWith(streamed);
      this.emitTimeline(turn, {
        type: "assistant_message",
        text: continues ? text.slice(streamed.length) : text,
        messageId: continues ? (turn.assistantMessageId ?? randomUUID()) : randomUUID(),
      });
    }
    turn.lastCompletedAssistantText = text;
    turn.assistantMessageId = null;
    turn.assistantStreamedText = "";
  }

  private handleToolCallEvent(turn: ActiveTurn, event: CursorStreamToolCallEvent): void {
    const mapped = mapCursorToolCall(event.tool_call, event.subtype);
    const callId = normalizeCursorToolCallId(event.call_id ?? randomUUID());
    const base = { type: "tool_call" as const, callId, name: mapped.name, detail: mapped.detail };
    if (mapped.status === "failed") {
      this.emitTimeline(turn, {
        ...base,
        status: "failed",
        error: mapped.error ?? "Tool call failed",
      });
    } else {
      this.emitTimeline(turn, { ...base, status: mapped.status, error: null });
    }
    if (mapped.todos && event.subtype === "completed") {
      this.emitTimeline(turn, { type: "todo", items: mapped.todos });
    }
  }

  private handleResultEvent(turn: ActiveTurn, event: CursorStreamResultEvent): void {
    this.settleTurn(turn);
    if (event.is_error) {
      this.emit({
        type: "turn_failed",
        provider: this.provider,
        turnId: turn.turnId,
        error: event.error ?? event.result ?? "Cursor turn failed",
      });
      return;
    }
    this.emit({
      type: "turn_completed",
      provider: this.provider,
      turnId: turn.turnId,
      usage: mapUsage(event),
    });
  }

  private handleExit(turn: ActiveTurn, code: number | null, stderr: string): void {
    if (turn.settled) {
      return;
    }
    this.settleTurn(turn);
    if (turn.interrupted) {
      this.emit({
        type: "turn_canceled",
        provider: this.provider,
        turnId: turn.turnId,
        reason: "Interrupted by user",
      });
      return;
    }
    const detail = stderr || `cursor-agent exited with code ${code ?? "null"} before the result`;
    this.logger.warn({ code, stderr }, "cursor-agent exited without a result event");
    this.emit({
      type: "turn_failed",
      provider: this.provider,
      turnId: turn.turnId,
      error: detail,
    });
  }

  private settleTurn(turn: ActiveTurn): void {
    turn.settled = true;
    turn.unsubscribe();
    if (this.activeTurn === turn) {
      this.activeTurn = null;
    }
  }

  private emitTimeline(turn: ActiveTurn, item: AgentTimelineItem): void {
    this.emit({ type: "timeline", provider: this.provider, turnId: turn.turnId, item });
  }

  private emit(event: AgentStreamEvent): void {
    for (const subscriber of this.subscribers) {
      subscriber(event);
    }
  }
}

export interface CursorAgentClientOptions {
  logger: Logger;
  runtimeSettings?: ProviderRuntimeSettings;
  runtime?: CursorRuntime;
  homeDir?: string;
}

export class CursorAgentClient implements AgentClient {
  readonly provider: AgentProvider = CURSOR_PROVIDER;
  readonly capabilities = CURSOR_CAPABILITIES;

  private readonly logger: Logger;
  private readonly cliRuntime: CursorCliRuntime;
  private readonly runtime: CursorRuntime;
  private readonly homeDir?: string;

  constructor(options: CursorAgentClientOptions) {
    this.logger = options.logger;
    this.cliRuntime = new CursorCliRuntime({
      logger: options.logger,
      runtimeSettings: options.runtimeSettings,
    });
    this.runtime = options.runtime ?? this.cliRuntime;
    this.homeDir = options.homeDir;
  }

  async createSession(
    config: AgentSessionConfig,
    launchContext?: AgentLaunchContext,
  ): Promise<AgentSession> {
    // Internal sessions skip the extra process; the first turn's init event supplies the id.
    const sessionId =
      config.internal === true
        ? null
        : await this.runtime.createChat({ cwd: config.cwd, env: launchContext?.env });
    return new CursorAgentSession({
      runtime: this.runtime,
      logger: this.logger,
      config,
      sessionId,
      systemPromptPending: true,
      launchEnv: launchContext?.env,
      homeDir: this.homeDir,
    });
  }

  async resumeSession(
    handle: AgentPersistenceHandle,
    overrides?: Partial<AgentSessionConfig>,
    launchContext?: AgentLaunchContext,
  ): Promise<AgentSession> {
    const sessionId = handle.nativeHandle ?? handle.sessionId;
    if (!sessionId) {
      throw new Error("Cursor resume requires a chat id");
    }
    const metadata = parsePersistenceMetadata(handle.metadata);
    const cwd = overrides?.cwd ?? metadata.cwd;
    if (!cwd) {
      throw new Error("Cursor resume requires a working directory");
    }
    const config: AgentSessionConfig = {
      ...overrides,
      provider: this.provider,
      cwd,
      model: overrides?.model ?? metadata.model,
      modeId: overrides?.modeId ?? metadata.modeId,
      systemPrompt: overrides?.systemPrompt ?? metadata.systemPrompt,
    };
    return new CursorAgentSession({
      runtime: this.runtime,
      logger: this.logger,
      config,
      sessionId,
      systemPromptPending: false,
      launchEnv: launchContext?.env,
      homeDir: this.homeDir,
    });
  }

  async fetchCatalog(
    options: FetchCatalogOptions,
    context?: ProviderRefreshContext,
  ): Promise<ProviderCatalog> {
    const rows = await runProviderRefreshActivity(context, "models", () =>
      this.runtime.listModels({
        cwd: options.scope === "global" ? homedir() : options.cwd,
        signal: context?.signal,
      }),
    );
    const models: AgentModelDefinition[] = rows.map((row) => ({
      provider: this.provider,
      id: row.id,
      label: row.label,
      isDefault: row.id === CURSOR_DEFAULT_MODEL_ID,
    }));
    return { models, modes: getCursorModes(), defaultModeId: CURSOR_DEFAULT_MODE_ID };
  }

  async listImportableSessions(
    options?: ListImportableSessionsOptions,
  ): Promise<ImportableProviderSession[]> {
    return listCursorImportableSessions({ ...options, homeDir: this.homeDir });
  }

  async importSession(input: ImportProviderSessionInput, context: ImportProviderSessionContext) {
    return importSessionFromPersistence({
      provider: this.provider,
      request: input,
      context,
      resumeSession: this.resumeSession.bind(this),
    });
  }

  async isAvailable(): Promise<boolean> {
    try {
      const { availability } = await this.cliRuntime.checkAvailable();
      return availability.available;
    } catch {
      return false;
    }
  }

  async getDiagnostic(): Promise<{ diagnostic: string }> {
    try {
      const { launch, availability } = await this.cliRuntime.checkAvailable();
      const cursorHome = resolveCursorHomeDir({ homeDir: this.homeDir });
      return {
        diagnostic: formatProviderDiagnostic("Cursor", [
          ...(await buildCommandResolutionDiagnosticRows(launch, {
            knownBinaryNames: [launch.command],
          })),
          ...(await buildBinaryDiagnosticRows(launch, availability)),
          {
            label: `Cursor config dir (${cursorHome})`,
            value: existsSync(cursorHome) ? "found" : "not found",
          },
        ]),
      };
    } catch (error) {
      this.logger.debug({ err: error }, "Cursor diagnostic lookup failed");
      return { diagnostic: formatProviderDiagnosticError("Cursor", error) };
    }
  }
}

export { CURSOR_CAPABILITIES };
