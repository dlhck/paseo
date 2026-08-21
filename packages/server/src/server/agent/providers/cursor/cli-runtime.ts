import type { ChildProcess } from "node:child_process";
import type { Logger } from "pino";

import {
  checkProviderLaunchAvailable,
  resolveProviderLaunch,
  type ProviderLaunchAvailability,
  type ProviderRuntimeSettings,
  type ResolvedProviderLaunch,
} from "../../provider-launch-config.js";
import { execCommand, spawnProcess } from "../../../../utils/spawn.js";
import { terminateWithTreeKill } from "../../../../utils/tree-kill.js";
import {
  buildCursorTurnArgs,
  parseCursorCreateChatOutput,
  parseCursorModelList,
  type CursorCommandInput,
  type CursorModelRow,
  type CursorRuntime,
  type CursorTurnInput,
  type CursorTurnProcess,
  type CursorTurnProcessEvent,
} from "./runtime.js";
import { parseCursorStreamLine } from "./stream-types.js";

export const CURSOR_BINARY_COMMAND = process.env.CURSOR_AGENT_COMMAND ?? "cursor-agent";

const STDERR_BUFFER_LIMIT = 8192;
const COMMAND_TIMEOUT_MS = 30_000;
const GRACEFUL_SHUTDOWN_TIMEOUT_MS = 2_000;
const FORCE_SHUTDOWN_TIMEOUT_MS = 1_000;

export interface CursorCliRuntimeOptions {
  logger: Logger;
  runtimeSettings?: ProviderRuntimeSettings;
}

export class CursorCliRuntime implements CursorRuntime {
  constructor(private readonly options: CursorCliRuntimeOptions) {}

  async resolveLaunch(): Promise<ResolvedProviderLaunch> {
    return resolveProviderLaunch({
      commandConfig: this.options.runtimeSettings?.command,
      defaultBinary: CURSOR_BINARY_COMMAND,
    });
  }

  async checkAvailable(): Promise<{
    launch: ResolvedProviderLaunch;
    availability: ProviderLaunchAvailability;
  }> {
    const launch = await this.resolveLaunch();
    const availability = await checkProviderLaunchAvailable(launch);
    return { launch, availability };
  }

  async startTurn(input: CursorTurnInput): Promise<CursorTurnProcess> {
    const launch = await this.resolveLaunch();
    const args = [...launch.args, ...buildCursorTurnArgs(input)];
    this.options.logger.debug(
      { command: launch.command, cwd: input.cwd, sessionId: input.sessionId ?? null },
      "Spawning cursor-agent turn",
    );
    // stdin must be closed: cursor-agent waits on an open stdin even in print mode.
    const child = spawnProcess(launch.command, args, {
      cwd: input.cwd,
      envOverlay: this.mergeEnv(input.env),
      stdio: ["ignore", "pipe", "pipe"],
    });
    return new CursorCliTurnProcess(child);
  }

  async createChat(input: CursorCommandInput): Promise<string> {
    const { stdout } = await this.runCommand(["create-chat"], input);
    return parseCursorCreateChatOutput(stdout);
  }

  async listModels(input: CursorCommandInput): Promise<CursorModelRow[]> {
    const { stdout } = await this.runCommand(["models"], input);
    return parseCursorModelList(stdout);
  }

  private async runCommand(
    subcommand: string[],
    input: CursorCommandInput,
  ): Promise<{ stdout: string; stderr: string }> {
    const launch = await this.resolveLaunch();
    return execCommand(launch.command, [...launch.args, ...subcommand], {
      cwd: input.cwd,
      envOverlay: this.mergeEnv(input.env),
      timeout: COMMAND_TIMEOUT_MS,
      signal: input.signal,
    });
  }

  private mergeEnv(env: Record<string, string> | undefined): Record<string, string> | undefined {
    const runtimeEnv = this.options.runtimeSettings?.env;
    if (!runtimeEnv && !env) {
      return undefined;
    }
    return { ...runtimeEnv, ...env };
  }
}

class CursorCliTurnProcess implements CursorTurnProcess {
  private readonly subscribers = new Set<(event: CursorTurnProcessEvent) => void>();
  private stdoutBuffer = "";
  private stderrBuffer = "";
  private exited = false;

  constructor(private readonly child: ChildProcess) {
    child.stdout?.on("data", (chunk: Buffer | string) => {
      this.stdoutBuffer += chunk.toString();
      this.flushLines(false);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      this.stderrBuffer += chunk.toString();
      if (this.stderrBuffer.length > STDERR_BUFFER_LIMIT) {
        this.stderrBuffer = this.stderrBuffer.slice(-STDERR_BUFFER_LIMIT);
      }
    });
    child.on("error", (error) => {
      this.stderrBuffer += `\n${error.message}`;
      this.handleExit(null, null);
    });
    child.on("exit", (code, signal) => {
      this.handleExit(code, signal);
    });
  }

  onEvent(callback: (event: CursorTurnProcessEvent) => void): () => void {
    this.subscribers.add(callback);
    return () => {
      this.subscribers.delete(callback);
    };
  }

  async terminate(): Promise<void> {
    if (this.exited) {
      return;
    }
    await terminateWithTreeKill(this.child, {
      gracefulTimeoutMs: GRACEFUL_SHUTDOWN_TIMEOUT_MS,
      forceTimeoutMs: FORCE_SHUTDOWN_TIMEOUT_MS,
    });
  }

  private flushLines(final: boolean): void {
    const lines = this.stdoutBuffer.split("\n");
    this.stdoutBuffer = final ? "" : (lines.pop() ?? "");
    for (const line of lines) {
      const event = parseCursorStreamLine(line);
      if (event) {
        this.emit({ type: "stream", event });
      }
    }
  }

  private handleExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exited) {
      return;
    }
    this.exited = true;
    this.flushLines(true);
    this.emit({ type: "exit", code, signal, stderr: this.stderrBuffer.trim() });
  }

  private emit(event: CursorTurnProcessEvent): void {
    for (const subscriber of this.subscribers) {
      subscriber(event);
    }
  }
}
