import type { z } from 'zod';
import type { JsonLlmClient } from '../llm/types.js';
import type {
  AgentCapabilities,
  AgentRuntime,
  StructuredTurnInput,
  StructuredTurnResult,
} from './agentRuntime.js';
import { createDiagnosticSanitizer, type DiagnosticSanitizer } from './diagnosticSanitizer.js';

const API_CAPABILITIES: AgentCapabilities = {
  loadSession: false,
  prompt: true,
};

export interface OpenAiRuntimeOptions {
  diagnosticEnv?: Record<string, string | undefined>;
}

export class OpenAiRuntimeError extends Error {
  constructor(readonly task: string, message: string) {
    super(message);
    this.name = 'OpenAiRuntimeError';
  }
}

export class OpenAiRuntime implements AgentRuntime {
  readonly kind = 'openai-compatible' as const;

  private readonly diagnostics: DiagnosticSanitizer;

  constructor(
    private readonly client: JsonLlmClient,
    options: OpenAiRuntimeOptions = {},
  ) {
    this.diagnostics = createDiagnosticSanitizer(options.diagnosticEnv ?? {});
  }

  async connect(): Promise<AgentCapabilities> {
    return API_CAPABILITIES;
  }

  async generateStructured<T extends z.ZodTypeAny>(
    input: StructuredTurnInput<T>,
  ): Promise<StructuredTurnResult<z.infer<T>>> {
    let generated: z.infer<T> | undefined;
    try {
      generated = await this.client.generateJson(input);
    } catch (error) {
      throw this.failure(input.task, error);
    }

    if (generated === undefined) {
      throw this.failure(input.task, new Error('client returned no structured result'));
    }

    let value: z.infer<T>;
    let rawText: string;
    try {
      value = input.schema.parse(generated);
      const serialized = JSON.stringify(value);
      if (serialized === undefined) throw new Error('structured result could not be serialized');
      rawText = serialized;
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

  /** The current JsonLlmClient contract has no abort handle, so this cannot abort an in-flight HTTP request. */
  async cancel(_reason: string): Promise<void> {}

  /** Idempotent no-op because JsonLlmClient owns no persistent resources or lifecycle hook. */
  async dispose(): Promise<void> {}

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
