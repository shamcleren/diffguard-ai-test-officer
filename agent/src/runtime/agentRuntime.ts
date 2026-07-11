import type { z } from 'zod';

export type AgentRuntimeKind = 'codebuddy-acp' | 'openai-compatible' | 'disabled';

export type AgentEvent =
  | { type: 'message' | 'thought'; text: string; at: string }
  | { type: 'tool-call'; id: string; title: string; status: string; at: string }
  | { type: 'permission'; id: string; action: string; outcome: 'allowed' | 'denied'; at: string }
  | {
    type: 'usage';
    inputTokens?: number;
    outputTokens?: number;
    contextTokens?: number;
    contextWindowTokens?: number;
    at: string;
  }
  | { type: 'warning'; message: string; at: string }
  | { type: 'error'; message: string; at: string };

export interface AgentCapabilities {
  protocol?: 'acp-v1';
  loadSession: boolean;
  prompt: boolean;
}

export interface StructuredTurnInput<T extends z.ZodTypeAny> {
  task: string;
  systemPrompt: string;
  userPrompt: string;
  schema: T;
}

export interface StructuredTurnResult<T> {
  value: T;
  rawText: string;
  events: AgentEvent[];
  sessionId?: string;
}

export interface AgentRuntime {
  readonly kind: AgentRuntimeKind;
  readonly required: boolean;
  connect(): Promise<AgentCapabilities>;
  generateStructured<T extends z.ZodTypeAny>(
    input: StructuredTurnInput<T>,
  ): Promise<StructuredTurnResult<z.infer<T>>>;
  cancel(reason: string): Promise<void>;
  dispose(): Promise<void>;
}
