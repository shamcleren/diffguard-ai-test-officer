import { resolve } from 'node:path';
import { Writable } from 'node:stream';
import * as acp from '@agentclientprotocol/sdk';
import type { z } from 'zod';
import { AcpChildProcess, childExitError } from './acpChildProcess.js';
import { cancelAcpSession, closeAcpSession } from './acpSessionLifecycle.js';
import { composeStructuredPrompt, parseStructuredOutput, recordSessionUpdate } from './acpTurn.js';
import type {
  AgentCapabilities,
  AgentEvent,
  AgentRuntime,
  StructuredTurnInput,
  StructuredTurnResult,
} from './agentRuntime.js';
import { assertPositiveSafeInteger, BoundedTextAccumulator, OutputLimitError } from './boundedStreams.js';
import { OperationControl } from './operationControl.js';
import { CodeBuddyAcpRuntimeError, RuntimeDiagnostics, rawErrorMessage } from './runtimeDiagnostics.js';

export { CodeBuddyAcpRuntimeError } from './runtimeDiagnostics.js';

const DEFAULT_MAX_STRUCTURED_OUTPUT_BYTES = 1024 * 1024;
const DEFAULT_MAX_ACP_LINE_BYTES = 1024 * 1024;
const PROCESS_STOP_GRACE_MS = 300;
const COOPERATIVE_CANCEL_GRACE_MS = 75;
const BOUNDED_RPC_MS = 100;

export interface CodeBuddyAcpRuntimeConfig {
  command: string;
  args: string[];
  cwd: string;
  timeoutMs: number;
  env?: Record<string, string | undefined>;
  maxStructuredOutputBytes?: number;
  maxAcpLineBytes?: number;
}

interface NormalizedConfig extends CodeBuddyAcpRuntimeConfig {
  cwd: string;
  maxStructuredOutputBytes: number;
  maxAcpLineBytes: number;
}

interface ActiveTurn {
  task: string;
  events: AgentEvent[];
  abortController: AbortController;
  control: OperationControl;
  output: BoundedTextAccumulator;
  session?: acp.ActiveSession;
  cancelError?: Error;
  cancelCleanup?: Promise<void>;
}

interface CompletedTurn<T> {
  value: T;
  rawText: string;
  sessionId: string;
}

export class CodeBuddyAcpRuntime implements AgentRuntime {
  readonly kind = 'codebuddy-acp' as const;

  private readonly config: NormalizedConfig;
  private readonly diagnostics: RuntimeDiagnostics;
  private childProcess?: AcpChildProcess;
  private connection?: acp.ClientConnection;
  private connectPromise?: Promise<AgentCapabilities>;
  private capabilities?: AgentCapabilities;
  private supportsSessionClose = false;
  private activeTurn?: ActiveTurn;
  private disposePromise?: Promise<void>;
  private cleanupPromise?: Promise<void>;
  private terminal = false;
  private disposing = false;

  constructor(config: CodeBuddyAcpRuntimeConfig) {
    assertPositiveSafeInteger(config.timeoutMs, 'CodeBuddy ACP timeoutMs');
    const maxStructuredOutputBytes = config.maxStructuredOutputBytes ?? DEFAULT_MAX_STRUCTURED_OUTPUT_BYTES;
    const maxAcpLineBytes = config.maxAcpLineBytes ?? DEFAULT_MAX_ACP_LINE_BYTES;
    assertPositiveSafeInteger(maxStructuredOutputBytes, 'CodeBuddy ACP maxStructuredOutputBytes');
    assertPositiveSafeInteger(maxAcpLineBytes, 'CodeBuddy ACP maxAcpLineBytes');
    this.config = {
      ...config,
      args: [...config.args],
      cwd: resolve(config.cwd),
      env: config.env ? { ...config.env } : undefined,
      maxStructuredOutputBytes,
      maxAcpLineBytes,
    };
    this.diagnostics = new RuntimeDiagnostics(config.env ?? {}, () => this.childProcess?.rawStderrTail ?? '');
  }

  connect(): Promise<AgentCapabilities> {
    if (this.capabilities) return Promise.resolve(this.capabilities);
    if (this.terminal || this.disposing || this.disposePromise) {
      return Promise.reject(this.connectionError(new Error('Runtime is no longer available.')));
    }
    this.connectPromise ??= this.connectWithDeadline();
    return this.connectPromise;
  }

  async generateStructured<T extends z.ZodTypeAny>(
    input: StructuredTurnInput<T>,
  ): Promise<StructuredTurnResult<z.infer<T>>> {
    if (this.activeTurn) throw new Error('CodeBuddy ACP runtime already has an active turn.');
    if (this.terminal || this.disposing || this.disposePromise) throw new Error('CodeBuddy ACP runtime is unavailable.');
    const timeoutError = new Error(`timed out after ${this.config.timeoutMs}ms`);
    const turn = this.createTurn(input.task, timeoutError);
    this.activeTurn = turn;

    try {
      const completed = await turn.control.race(this.runTurn(input, turn));
      await turn.control.race(this.closeSessionSafely(turn));
      if (turn.control.error) throw turn.control.error;
      return { ...completed, events: [...turn.events] };
    } catch (error) {
      throw await this.finishFailedTurn(turn, error);
    } finally {
      turn.control.finish();
      turn.session?.dispose();
      if (this.activeTurn === turn) this.activeTurn = undefined;
    }
  }

  async cancel(reason: string): Promise<void> {
    const turn = this.activeTurn;
    if (!turn) return;
    const safeReason = this.diagnostics.safe(reason);
    const cancellation = new Error(`cancelled: ${safeReason}`);
    if (!turn.control.interrupt(cancellation)) return;
    turn.cancelError = cancellation;
    turn.events.push({
      type: 'warning',
      message: this.diagnostics.safe(`CodeBuddy ACP turn cancelled: ${safeReason}`),
      at: now(),
    });
    turn.abortController.abort(cancellation);
    const cancelSent = this.sendSessionCancelWithin(turn, BOUNDED_RPC_MS);
    turn.cancelCleanup = this.finishCooperativeCancellation(cancelSent, cancellation);
    void turn.cancelCleanup.catch(() => undefined);
    await cancelSent;
  }

  dispose(): Promise<void> {
    this.disposePromise ??= this.disposeInternal();
    return this.disposePromise;
  }

  private createTurn(task: string, timeoutError: Error): ActiveTurn {
    return {
      task,
      events: [],
      abortController: new AbortController(),
      control: new OperationControl(this.config.timeoutMs, timeoutError),
      output: new BoundedTextAccumulator(this.config.maxStructuredOutputBytes),
    };
  }

  private async connectWithDeadline(): Promise<AgentCapabilities> {
    const timeoutError = new Error(`timed out after ${this.config.timeoutMs}ms`);
    const control = new OperationControl(this.config.timeoutMs, timeoutError);
    try {
      return await control.race(this.openConnection(control));
    } catch (error) {
      const cause = control.error ?? this.childProcess?.transportError ?? error;
      if (cause instanceof acp.RequestError) await nextEventLoopTurn();
      const publicError = this.connectionError(cause);
      const cleanup = this.beginTerminalCleanup(cause);
      if (!control.error) await this.confirmCleanup(cleanup);
      throw publicError;
    } finally {
      control.finish();
    }
  }

  private async openConnection(control: OperationControl): Promise<AgentCapabilities> {
    this.childProcess = new AcpChildProcess({
      command: this.config.command,
      args: this.config.args,
      cwd: this.config.cwd,
      env: { ...process.env, ...this.config.env },
      maxLineBytes: this.config.maxAcpLineBytes,
    });
    const client = acp
      .client({ name: 'DiffGuard' })
      .onRequest(acp.methods.client.session.requestPermission, ({ params }) => this.denyPermissionRequest(params));
    this.connection = client.connect(acp.ndJsonStream(
      Writable.toWeb(this.childProcess.child.stdin),
      this.childProcess.input,
    ));

    const initialized = await control.race(this.childProcess.raceExit(this.connection.agent.request(
      acp.methods.agent.initialize,
      {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: { name: 'DiffGuard', version: '0.2.0' },
      },
    )));
    if (initialized.protocolVersion !== acp.PROTOCOL_VERSION) {
      throw new Error(`unsupported protocol version ${initialized.protocolVersion}; expected ${acp.PROTOCOL_VERSION}`);
    }
    this.supportsSessionClose = initialized.agentCapabilities?.sessionCapabilities?.close != null;
    this.capabilities = {
      protocol: 'acp-v1',
      loadSession: initialized.agentCapabilities?.loadSession === true,
      prompt: true,
    };
    return this.capabilities;
  }

  private async runTurn<T extends z.ZodTypeAny>(
    input: StructuredTurnInput<T>,
    turn: ActiveTurn,
  ): Promise<CompletedTurn<z.infer<T>>> {
    await turn.control.race(this.connect());
    const agent = this.connection?.agent;
    if (!agent) throw new Error('ACP client is not connected');
    turn.session = await turn.control.race(this.childProcess!.raceExit(agent.buildSession({
      cwd: this.config.cwd,
      mcpServers: [],
    }).start({ cancellationSignal: turn.abortController.signal })));
    turn.session.prompt(composeStructuredPrompt(input), { cancellationSignal: turn.abortController.signal });

    for (;;) {
      const message = await turn.control.race(this.childProcess!.raceExit(turn.session.nextUpdate()));
      if (message.kind === 'stop') {
        this.recordStopUsage(message.response, turn.events);
        if (message.stopReason === 'cancelled') throw new Error('agent reported cancellation');
        break;
      }
      recordSessionUpdate(message.update, turn.events, turn.output);
    }
    if (turn.control.error) throw turn.control.error;
    const rawText = turn.output.text();
    return { value: parseStructuredOutput(rawText, input), rawText, sessionId: turn.session.sessionId };
  }

  private async finishFailedTurn(turn: ActiveTurn, error: unknown): Promise<CodeBuddyAcpRuntimeError> {
    if (!turn.control.error && this.connection?.signal.aborted) await this.childProcess?.waitForExitObservation(100);
    let cause = turn.control.error ?? this.childProcess?.transportError ?? error;
    const childExit = this.childProcess?.exit;
    const unexpectedEof = this.connection?.signal.aborted && !childExit && !turn.control.error;
    if (unexpectedEof) cause = this.childProcess?.transportError ?? new Error('ACP stdout reached EOF while process remained alive');
    if (childExit && !turn.control.error && !this.childProcess?.transportError && !unexpectedEof) {
      cause = childExitError(childExit);
    }
    if (cause instanceof acp.RequestError) await nextEventLoopTurn();

    const fatal = Boolean(turn.control.error) || unexpectedEof || Boolean(childExit) || cause instanceof OutputLimitError;
    if (fatal) {
      turn.abortController.abort(cause);
      if (turn.cancelError !== cause) {
        const cleanup = turn.control.error
          ? this.timeoutThenTerminate(turn, cause)
          : this.beginTerminalCleanup(cause);
        if (turn.control.error) {
          turn.cancelCleanup = cleanup;
          void cleanup.catch(() => undefined);
        }
        if (!turn.control.error) await this.confirmCleanup(cleanup);
      }
    } else {
      try {
        await turn.control.race(this.closeSessionSafely(turn));
      } catch (interruption) {
        cause = turn.control.error ?? interruption;
        turn.abortController.abort(cause);
        const cleanup = this.timeoutThenTerminate(turn, cause);
        turn.cancelCleanup = cleanup;
        void cleanup.catch(() => undefined);
      }
    }
    return this.turnError(turn, cause);
  }

  private async closeSessionSafely(turn: ActiveTurn): Promise<void> {
    const sessionId = turn.session?.sessionId;
    const agent = this.connection?.agent;
    if (!this.supportsSessionClose || !sessionId || !agent || this.connection?.signal.aborted) return;
    const error = await closeAcpSession(agent, sessionId, Math.min(BOUNDED_RPC_MS, this.config.timeoutMs));
    if (error) {
      turn.events.push({
        type: 'warning',
        message: this.diagnostics.safe(`CodeBuddy ACP session close failed: ${rawErrorMessage(error)}`),
        at: now(),
      });
    }
  }

  private denyPermissionRequest(params: acp.RequestPermissionRequest): acp.RequestPermissionResponse {
    const turn = this.activeTurn;
    const reject = params.options.find((option) => option.kind === 'reject_always')
      ?? params.options.find((option) => option.kind === 'reject_once');
    if (turn) {
      turn.events.push({
        type: 'permission',
        id: params.toolCall.toolCallId,
        action: params.toolCall.title ?? params.toolCall.kind ?? params.toolCall.toolCallId,
        outcome: 'denied',
        at: now(),
      });
    }
    if (!turn || turn.control.error || !reject) return { outcome: { outcome: 'cancelled' } };
    return { outcome: { outcome: 'selected', optionId: reject.optionId } };
  }

  private recordStopUsage(response: acp.PromptResponse, events: AgentEvent[]): void {
    if (!response.usage) return;
    events.push({
      type: 'usage',
      inputTokens: response.usage.inputTokens,
      outputTokens: response.usage.outputTokens,
      at: now(),
    });
  }

  private async timeoutThenTerminate(turn: ActiveTurn, cause: unknown): Promise<void> {
    await this.sendSessionCancelWithin(turn, BOUNDED_RPC_MS);
    await this.beginTerminalCleanup(cause);
  }

  private async finishCooperativeCancellation(cancelSent: Promise<void>, cause: unknown): Promise<void> {
    await cancelSent;
    await delay(COOPERATIVE_CANCEL_GRACE_MS);
    await this.beginTerminalCleanup(cause);
  }

  private async sendSessionCancelWithin(turn: ActiveTurn, timeoutMs: number): Promise<void> {
    const sessionId = turn.session?.sessionId;
    const agent = this.connection?.agent;
    if (!sessionId || !agent) return;
    const error = await cancelAcpSession(agent, sessionId, timeoutMs);
    if (error) {
      turn.events.push({
        type: 'warning',
        message: this.diagnostics.safe(`CodeBuddy ACP cancellation failed: ${rawErrorMessage(error)}`),
        at: now(),
      });
    }
  }

  private beginTerminalCleanup(cause: unknown): Promise<void> {
    this.terminal = true;
    this.capabilities = undefined;
    this.activeTurn?.session?.dispose();
    this.connection?.close(cause);
    this.cleanupPromise ??= this.terminateChildTree();
    void this.cleanupPromise.catch(() => undefined);
    return this.cleanupPromise;
  }

  private async terminateChildTree(): Promise<void> {
    if (this.childProcess) await this.childProcess.terminate(PROCESS_STOP_GRACE_MS);
  }

  private async confirmCleanup(cleanup: Promise<void>): Promise<void> {
    try {
      await cleanup;
    } catch (error) {
      throw this.connectionError(error);
    }
  }

  private async disposeInternal(): Promise<void> {
    this.disposing = true;
    if (this.activeTurn) await this.cancel('runtime disposed');
    const cleanup = this.beginTerminalCleanup(new Error('runtime disposed'));
    try {
      await Promise.all([cleanup, this.activeTurn?.cancelCleanup ?? Promise.resolve()]);
    } catch (error) {
      throw this.connectionError(error);
    } finally {
      this.connection = undefined;
      this.capabilities = undefined;
    }
  }

  private connectionError(cause: unknown) {
    const events: AgentEvent[] = [];
    return this.diagnostics.failure('CodeBuddy ACP connection failed', cause, events);
  }

  private turnError(turn: ActiveTurn, cause: unknown) {
    return this.diagnostics.failure(`CodeBuddy ACP task "${turn.task}" failed`, cause, turn.events);
  }
}

function now(): string {
  return new Date().toISOString();
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

function nextEventLoopTurn(): Promise<void> {
  return new Promise((resolveTurn) => setImmediate(resolveTurn));
}
