import type { z } from 'zod';

export type LlmMode = 'auto' | 'off' | 'required';

export interface LlmConfig {
  provider: 'deepseek' | 'openai-compatible' | 'codeagent';
  enabled: boolean;
  required: boolean;
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  timeoutMs: number;
  command?: string;
}

export interface GenerateJsonInput<TSchema extends z.ZodTypeAny> {
  task: string;
  systemPrompt: string;
  userPrompt: string;
  schema: TSchema;
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
}

export interface JsonLlmClient {
  enabled: boolean;
  required?: boolean;
  generateJson<TSchema extends z.ZodTypeAny>(input: GenerateJsonInput<TSchema>): Promise<z.infer<TSchema> | undefined>;
}
