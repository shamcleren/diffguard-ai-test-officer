import type { z } from 'zod';
import type { JsonLlmClient } from '../llm/types.js';
import type {
  AgentCapabilities,
  AgentRuntime,
  StructuredTurnInput,
  StructuredTurnResult,
} from './agentRuntime.js';
import { stringifyCanonicalJson } from './canonicalJson.js';
import { createDiagnosticSanitizer, type DiagnosticSanitizer } from './diagnosticSanitizer.js';

const API_CAPABILITIES: AgentCapabilities = Object.freeze({
  loadSession: false,
  prompt: true,
});

export interface OpenAiRuntimeOptions {
  diagnosticEnv?: Record<string, string | undefined>;
  required: boolean;
  timeoutMs: number;
}

export class OpenAiRuntimeError extends Error {
  constructor(readonly task: string, message: string) {
    super(message);
    this.name = 'OpenAiRuntimeError';
  }
}

export class OpenAiRuntime implements AgentRuntime {
  readonly kind = 'openai-compatible' as const;
  readonly required: boolean;

  private readonly diagnostics: DiagnosticSanitizer;
  private readonly timeoutMs: number;
  private activeTurn?: ActiveTurn;
  private disposed = false;
  private disposePromise?: Promise<void>;

  constructor(
    private readonly client: JsonLlmClient,
    options: OpenAiRuntimeOptions,
  ) {
    this.diagnostics = createDiagnosticSanitizer(options.diagnosticEnv ?? {});
    this.required = options.required;
    this.timeoutMs = options.timeoutMs;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs <= 0) {
      throw new Error('OpenAI-compatible runtime timeoutMs must be a positive safe integer.');
    }
  }

  async connect(): Promise<AgentCapabilities> {
    if (this.disposed) throw this.failure('connect', new Error('runtime disposed'));
    return API_CAPABILITIES;
  }

  /** rawText is canonical JSON of the schema-validated output, not the provider's original response text. */
  async generateStructured<T extends z.ZodTypeAny>(
    input: StructuredTurnInput<T>,
  ): Promise<StructuredTurnResult<z.infer<T>>> {
    if (this.disposed) throw this.failure(input.task, new Error('runtime disposed'));
    if (this.activeTurn) throw this.failure(input.task, new Error('runtime already has an active turn'));

    const turn = createActiveTurn(input.task);
    this.activeTurn = turn;
    const timeout = setTimeout(() => {
      this.interrupt(turn, this.failure(input.task, new Error(`timed out after ${this.timeoutMs}ms`)));
    }, this.timeoutMs);
    let generated: z.infer<T> | undefined;
    try {
      const generation = Promise.resolve().then(() => this.client.generateJson({
        ...input,
        signal: turn.abortController.signal,
      }));
      generated = await Promise.race([generation, turn.interruption]);
    } catch (error) {
      if (error instanceof OpenAiRuntimeError) throw error;
      throw this.failure(input.task, error);
    } finally {
      clearTimeout(timeout);
      turn.resolveSettled();
      if (this.activeTurn === turn) this.activeTurn = undefined;
    }

    if (generated === undefined) {
      throw this.failure(input.task, new Error('client returned no structured result'));
    }

    const value = generated;
    let rawText: string;
    try {
      rawText = stringifyCanonicalJson(value);
    } catch (error) {
      throw this.failure(input.task, error);
    }

    return {
      value,
      rawText,
      events: [{
        type: 'message',
        text: 'OpenAI-compatible runtime completed structured generation.',
        at: new Date().toISOString(),
      }],
    };
  }

  /** Aborts the delegated request and authoritatively rejects the active local turn. */
  async cancel(reason: string): Promise<void> {
    const turn = this.activeTurn;
    if (!turn) return;
    this.interrupt(turn, this.failure(turn.task, new Error(`cancelled: ${reason}`)));
    await turn.settled;
  }

  /** Idempotently cancels active work and permanently closes this runtime. */
  dispose(): Promise<void> {
    this.disposePromise ??= this.disposeInternal();
    return this.disposePromise;
  }

  private async disposeInternal(): Promise<void> {
    this.disposed = true;
    await this.cancel('runtime disposed');
  }

  private interrupt(turn: ActiveTurn, error: OpenAiRuntimeError): void {
    if (turn.interrupted) return;
    turn.interrupted = true;
    turn.abortController.abort(error);
    turn.rejectInterruption(error);
  }

  private failure(task: string, error: unknown): OpenAiRuntimeError {
    const safeTask = this.diagnostics.sanitize(task);
    const rawMessage = error instanceof Error ? error.message : String(error);
    const safeCause = this.diagnostics.sanitize(rawMessage);
    const message = this.diagnostics.sanitize(
      `OpenAI-compatible runtime failed for task ${safeTask}: ${safeCause}`,
    );
    return new OpenAiRuntimeError(safeTask, message);
  }
}

interface ActiveTurn {
  task: string;
  abortController: AbortController;
  interruption: Promise<never>;
  rejectInterruption: (error: OpenAiRuntimeError) => void;
  settled: Promise<void>;
  resolveSettled: () => void;
  interrupted: boolean;
}

function createActiveTurn(task: string): ActiveTurn {
  let rejectInterruption!: (error: OpenAiRuntimeError) => void;
  let resolveSettled!: () => void;
  const interruption = new Promise<never>((_resolve, reject) => {
    rejectInterruption = reject;
  });
  const settled = new Promise<void>((resolve) => {
    resolveSettled = resolve;
  });
  return {
    task,
    abortController: new AbortController(),
    interruption,
    rejectInterruption,
    settled,
    resolveSettled,
    interrupted: false,
  };
}
