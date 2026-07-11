import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import * as acp from '@agentclientprotocol/sdk';
import type { z } from 'zod';
import type {
  AgentCapabilities,
  AgentEvent,
  AgentRuntime,
  StructuredTurnInput,
  StructuredTurnResult,
} from './agentRuntime.js';

const STDERR_TAIL_LIMIT = 8_192;
const CHILD_STOP_GRACE_MS = 300;

export interface CodeBuddyAcpRuntimeConfig {
  command: string;
  args: string[];
  cwd: string;
  timeoutMs: number;
  env?: Record<string, string | undefined>;
}

export class CodeBuddyAcpRuntimeError extends Error {
  readonly events: readonly AgentEvent[];

  constructor(message: string, events: readonly AgentEvent[], options?: ErrorOptions) {
    super(message, options);
    this.name = 'CodeBuddyAcpRuntimeError';
    this.events = Object.freeze([...events]);
  }
}

interface ActiveTurn {
  task: string;
  events: AgentEvent[];
  abortController: AbortController;
  session?: acp.ActiveSession;
  cancelled: boolean;
}

interface ChildExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
}

export class CodeBuddyAcpRuntime implements AgentRuntime {
  readonly kind = 'codebuddy-acp' as const;

  private readonly config: CodeBuddyAcpRuntimeConfig;
  private child?: ChildProcessWithoutNullStreams;
  private connection?: acp.ClientConnection;
  private connectPromise?: Promise<AgentCapabilities>;
  private capabilities?: AgentCapabilities;
  private activeTurn?: ActiveTurn;
  private disposePromise?: Promise<void>;
  private disposing = false;
  private stderrTail = '';
  private readonly stderrDecoder = new StringDecoder('utf8');
  private childExit?: ChildExit;
  private childExitPromise?: Promise<ChildExit>;
  private resolveChildExit?: (exit: ChildExit) => void;
  private stderrListener?: (chunk: Buffer | string) => void;
  private childErrorListener?: (error: Error) => void;
  private childCloseListener?: (code: number | null, signal: NodeJS.Signals | null) => void;

  constructor(config: CodeBuddyAcpRuntimeConfig) {
    if (!Number.isFinite(config.timeoutMs) || config.timeoutMs <= 0) {
      throw new Error('CodeBuddy ACP timeoutMs must be a positive number.');
    }
    this.config = {
      ...config,
      args: [...config.args],
      cwd: resolve(config.cwd),
      env: config.env ? { ...config.env } : undefined,
    };
  }

  connect(): Promise<AgentCapabilities> {
    if (this.capabilities) return Promise.resolve(this.capabilities);
    if (this.disposing || this.disposePromise) {
      return Promise.reject(new Error('CodeBuddy ACP runtime has been disposed.'));
    }
    this.connectPromise ??= this.startConnection();
    return this.connectPromise;
  }

  async generateStructured<T extends z.ZodTypeAny>(
    input: StructuredTurnInput<T>,
  ): Promise<StructuredTurnResult<z.infer<T>>> {
    if (this.activeTurn) throw new Error('CodeBuddy ACP runtime already has an active turn.');
    if (this.disposing || this.disposePromise) throw new Error('CodeBuddy ACP runtime has been disposed.');

    const turn: ActiveTurn = {
      task: input.task,
      events: [],
      abortController: new AbortController(),
      cancelled: false,
    };
    this.activeTurn = turn;

    let timedOut = false;
    let timeoutCleanup: Promise<void> | undefined;
    const timeoutError = new Error(`CodeBuddy ACP task "${input.task}" timed out after ${this.config.timeoutMs}ms.`);
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        timeoutCleanup = this.abortTimedOutTurn(turn, timeoutError);
        void timeoutCleanup.then(() => reject(timeoutError), () => reject(timeoutError));
      }, this.config.timeoutMs);
    });

    try {
      return await Promise.race([this.runTurn(input, turn), timeout]);
    } catch (error) {
      let failure = error;
      if (timedOut) {
        await timeoutCleanup;
        failure = timeoutError;
      } else if (!this.disposing && errorMessage(error).includes('ACP connection closed')) {
        await this.waitForChildExit(100);
      }
      if (!timedOut && this.childExit && !this.disposing) failure = this.childExitError(this.childExit);
      if (!timedOut && failure instanceof acp.RequestError) await nextEventLoopTurn();
      throw this.createTurnError(turn, failure);
    } finally {
      if (timer) clearTimeout(timer);
      turn.session?.dispose();
      if (this.activeTurn === turn) this.activeTurn = undefined;
    }
  }

  async cancel(reason: string): Promise<void> {
    const turn = this.activeTurn;
    if (!turn || turn.cancelled) return;

    turn.cancelled = true;
    turn.events.push({ type: 'warning', message: `CodeBuddy ACP turn cancelled: ${reason}`, at: now() });
    turn.abortController.abort(reason);
    await this.sendSessionCancel(turn);
  }

  dispose(): Promise<void> {
    this.disposePromise ??= this.disposeInternal();
    return this.disposePromise;
  }

  private async startConnection(): Promise<AgentCapabilities> {
    try {
      this.spawnChild();
      const child = this.child;
      if (!child) throw new Error('CodeBuddy ACP process was not created.');

      const input = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>;
      const stream = acp.ndJsonStream(Writable.toWeb(child.stdin), input);
      const client = acp
        .client({ name: 'DiffGuard' })
        .onRequest(acp.methods.client.session.requestPermission, ({ params }) => this.denyPermissionRequest(params));
      this.connection = client.connect(stream);

      const initialized = await this.raceChildExit(this.connection.agent.request(
        acp.methods.agent.initialize,
        {
          protocolVersion: acp.PROTOCOL_VERSION,
          clientCapabilities: {},
          clientInfo: { name: 'DiffGuard', version: '0.2.0' },
        },
      ));
      if (initialized.protocolVersion !== acp.PROTOCOL_VERSION) {
        throw new Error(
          `CodeBuddy ACP negotiated unsupported protocol version ${initialized.protocolVersion}; expected ${acp.PROTOCOL_VERSION}.`,
        );
      }

      this.capabilities = {
        protocol: 'acp-v1',
        loadSession: initialized.agentCapabilities?.loadSession === true,
        prompt: true,
      };
      return this.capabilities;
    } catch (error) {
      const unexpectedExit = this.childExit;
      this.connection?.close(error);
      await this.terminateChild();
      throw this.createConnectionError(unexpectedExit ? this.childExitError(unexpectedExit) : error);
    }
  }

  private spawnChild(): void {
    const child = spawn(this.config.command, this.config.args, {
      cwd: this.config.cwd,
      env: { ...process.env, ...this.config.env },
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    this.childExitPromise = new Promise((resolveExit) => {
      this.resolveChildExit = resolveExit;
    });

    this.stderrListener = (chunk) => {
      const text = typeof chunk === 'string' ? chunk : this.stderrDecoder.write(chunk);
      this.appendStderr(text);
    };
    this.childErrorListener = (error) => this.recordChildExit({ code: null, signal: null, error });
    this.childCloseListener = (code, signal) => {
      this.appendStderr(this.stderrDecoder.end());
      this.recordChildExit({ code, signal });
    };
    child.stderr.on('data', this.stderrListener);
    child.once('error', this.childErrorListener);
    child.once('close', this.childCloseListener);
  }

  private async runTurn<T extends z.ZodTypeAny>(
    input: StructuredTurnInput<T>,
    turn: ActiveTurn,
  ): Promise<StructuredTurnResult<z.infer<T>>> {
    await this.connect();
    const agent = this.connection?.agent;
    if (!agent) throw new Error('CodeBuddy ACP client is not connected.');

    const session = await this.raceChildExit(agent.buildSession({
      cwd: this.config.cwd,
      mcpServers: [],
    }).start({ cancellationSignal: turn.abortController.signal }));
    turn.session = session;

    session.prompt(composePrompt(input), { cancellationSignal: turn.abortController.signal });
    let rawText = '';
    for (;;) {
      const message = await this.raceChildExit(session.nextUpdate());
      if (message.kind === 'stop') {
        if (message.response.usage) {
          turn.events.push({
            type: 'usage',
            inputTokens: message.response.usage.inputTokens,
            outputTokens: message.response.usage.outputTokens,
            at: now(),
          });
        }
        if (message.stopReason === 'cancelled') {
          throw new Error(`CodeBuddy ACP task "${input.task}" was cancelled.`);
        }
        break;
      }
      rawText += this.recordUpdate(message.update, turn.events);
    }

    const parsed = parseJsonForTask(rawText, input.task);
    let value: z.infer<T>;
    try {
      value = input.schema.parse(parsed);
    } catch (error) {
      throw new Error(
        `CodeBuddy ACP response failed schema validation for task "${input.task}": ${errorMessage(error)}`,
        { cause: error },
      );
    }
    return { value, rawText, events: [...turn.events], sessionId: session.sessionId };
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
    if (!turn || turn.abortController.signal.aborted || !reject) {
      return { outcome: { outcome: 'cancelled' } };
    }
    return { outcome: { outcome: 'selected', optionId: reject.optionId } };
  }

  private recordUpdate(update: acp.SessionUpdate, events: AgentEvent[]): string {
    const at = now();
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
        if (update.content.type !== 'text') return '';
        events.push({ type: 'message', text: update.content.text, at });
        return update.content.text;
      case 'agent_thought_chunk':
        if (update.content.type === 'text') events.push({ type: 'thought', text: update.content.text, at });
        return '';
      case 'tool_call':
        events.push({
          type: 'tool-call',
          id: update.toolCallId,
          title: update.title,
          status: update.status ?? 'pending',
          at,
        });
        return '';
      case 'tool_call_update':
        events.push({
          type: 'tool-call',
          id: update.toolCallId,
          title: update.title ?? `Tool call ${update.toolCallId}`,
          status: update.status ?? 'updated',
          at,
        });
        return '';
      case 'plan':
        events.push({
          type: 'thought',
          text: update.entries.map((entry) => `${entry.status}: ${entry.content}`).join('\n'),
          at,
        });
        return '';
      case 'plan_update':
        events.push({ type: 'thought', text: describePlanUpdate(update), at });
        return '';
      case 'usage_update':
        events.push({
          type: 'usage',
          contextTokens: update.used,
          contextWindowTokens: update.size,
          at,
        });
        return '';
      default:
        return '';
    }
  }

  private createTurnError(turn: ActiveTurn, cause: unknown): CodeBuddyAcpRuntimeError {
    const message = this.failureMessage(`CodeBuddy ACP task "${turn.task}" failed`, cause);
    turn.events.push({ type: 'error', message, at: now() });
    return new CodeBuddyAcpRuntimeError(message, turn.events, { cause });
  }

  private createConnectionError(cause: unknown): CodeBuddyAcpRuntimeError {
    const message = this.failureMessage('CodeBuddy ACP connection failed', cause);
    const events: AgentEvent[] = [{ type: 'error', message, at: now() }];
    return new CodeBuddyAcpRuntimeError(message, events, { cause });
  }

  private failureMessage(scope: string, cause: unknown): string {
    const causeMessage = errorMessage(cause);
    const stderr = this.stderrTail.trim();
    const stderrContext = stderr && !causeMessage.includes('stderr tail:') ? ` stderr tail:\n${stderr}` : '';
    return `${scope}: ${causeMessage}.${stderrContext}`;
  }

  private async abortTimedOutTurn(turn: ActiveTurn, error: Error): Promise<void> {
    if (!turn.cancelled) {
      turn.cancelled = true;
      turn.events.push({ type: 'warning', message: error.message, at: now() });
      turn.abortController.abort(error);
    }
    await this.sendSessionCancelWithin(turn, 50);
    turn.session?.dispose();
    this.connection?.close(error);
    await this.terminateChild();
  }

  private async sendSessionCancel(turn: ActiveTurn): Promise<void> {
    const sessionId = turn.session?.sessionId;
    if (!sessionId || !this.connection) return;
    try {
      await this.connection.agent.notify(acp.methods.agent.session.cancel, { sessionId });
    } catch (error) {
      turn.events.push({
        type: 'warning',
        message: `CodeBuddy ACP cancellation notification failed: ${errorMessage(error)}`,
        at: now(),
      });
    }
  }

  private async sendSessionCancelWithin(turn: ActiveTurn, timeoutMs: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.sendSessionCancel(turn),
        new Promise<void>((resolveDelay) => {
          timer = setTimeout(resolveDelay, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async disposeInternal(): Promise<void> {
    this.disposing = true;
    await this.cancel('runtime disposed');
    this.activeTurn?.session?.dispose();
    this.connection?.close(new Error('CodeBuddy ACP runtime disposed.'));
    await this.terminateChild();
    this.removeChildListeners();
    this.connection = undefined;
    this.capabilities = undefined;
  }

  private async terminateChild(): Promise<void> {
    const child = this.child;
    if (!child || this.childExit) return;

    child.kill('SIGTERM');
    await this.waitForChildExit(CHILD_STOP_GRACE_MS);
    if (!this.childExit) {
      child.kill('SIGKILL');
      await this.waitForChildExit(CHILD_STOP_GRACE_MS);
    }
  }

  private async waitForChildExit(timeoutMs: number): Promise<void> {
    if (this.childExit || !this.childExitPromise) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.childExitPromise,
        new Promise<void>((resolveDelay) => {
          timer = setTimeout(resolveDelay, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private raceChildExit<T>(operation: Promise<T>): Promise<T> {
    const childExit = this.childExitPromise;
    if (!childExit) return operation;
    return Promise.race([
      operation,
      childExit.then<never>((exit) => {
        throw this.childExitError(exit);
      }),
    ]);
  }

  private recordChildExit(exit: ChildExit): void {
    if (this.childExit) return;
    this.childExit = exit;
    this.resolveChildExit?.(exit);
  }

  private childExitError(exit: ChildExit): Error {
    const detail = exit.error
      ? `failed to start: ${exit.error.message}`
      : exit.signal
        ? `exited unexpectedly from signal ${exit.signal}`
        : `exited unexpectedly with code ${exit.code ?? 'unknown'}`;
    const stderr = this.stderrTail.trim();
    return new Error(`CodeBuddy ACP process ${detail}.${stderr ? ` stderr tail:\n${stderr}` : ''}`, {
      cause: exit.error,
    });
  }

  private appendStderr(text: string): void {
    if (!text) return;
    this.stderrTail = `${this.stderrTail}${text}`.slice(-STDERR_TAIL_LIMIT);
  }

  private removeChildListeners(): void {
    if (!this.child) return;
    if (this.stderrListener) this.child.stderr.off('data', this.stderrListener);
    if (this.childErrorListener) this.child.off('error', this.childErrorListener);
    if (this.childCloseListener) this.child.off('close', this.childCloseListener);
    this.stderrListener = undefined;
    this.childErrorListener = undefined;
    this.childCloseListener = undefined;
  }
}

function composePrompt(input: StructuredTurnInput<z.ZodTypeAny>): string {
  return [
    input.systemPrompt,
    `Task: ${input.task}`,
    input.userPrompt,
    'Respond with exactly one JSON document matching the requested schema. Do not include commentary or Markdown.',
  ].join('\n\n');
}

function parseJsonForTask(rawText: string, task: string): unknown {
  const trimmed = rawText.trim();
  const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
  const jsonText = fenced?.[1] ?? trimmed;
  try {
    return JSON.parse(jsonText);
  } catch (error) {
    throw new Error(
      `CodeBuddy ACP returned invalid JSON for task "${task}": ${errorMessage(error)}`,
      { cause: error },
    );
  }
}

function describePlanUpdate(update: Extract<acp.SessionUpdate, { sessionUpdate: 'plan_update' }>): string {
  const plan = update.plan;
  if (plan.type === 'items') return plan.entries.map((entry) => `${entry.status}: ${entry.content}`).join('\n');
  if (plan.type === 'markdown') return plan.content;
  return `Plan updated: ${plan.uri}`;
}

function errorMessage(error: unknown): string {
  if (error instanceof acp.RequestError) {
    const details = requestErrorDetails(error.data);
    return details ? `${error.message}: ${details}` : error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

function requestErrorDetails(data: unknown): string | undefined {
  if (!data || typeof data !== 'object' || !('details' in data)) return undefined;
  return typeof data.details === 'string' ? data.details : undefined;
}

function now(): string {
  return new Date().toISOString();
}

function nextEventLoopTurn(): Promise<void> {
  return new Promise((resolveTurn) => setImmediate(resolveTurn));
}
