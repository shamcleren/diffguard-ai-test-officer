import type { z } from 'zod';
import type { AgentRuntime } from '../runtime/agentRuntime.js';
import type { GenerateJsonInput, JsonLlmClient } from './types.js';

export function asJsonLlmClient(runtime: AgentRuntime): JsonLlmClient {
  return {
    enabled: runtime.kind !== 'disabled',
    required: runtime.required,
    async generateJson<TSchema extends z.ZodTypeAny>(
      input: GenerateJsonInput<TSchema>,
    ): Promise<z.infer<TSchema> | undefined> {
      return (await runtime.generateStructured(input)).value;
    },
  };
}
