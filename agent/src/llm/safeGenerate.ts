import type { z } from 'zod';
import type { GenerateJsonInput, JsonLlmClient } from './types.js';

export async function safeGenerateJson<TSchema extends z.ZodTypeAny>(
  llm: JsonLlmClient | undefined,
  input: GenerateJsonInput<TSchema>,
): Promise<z.infer<TSchema> | undefined> {
  if (!llm?.enabled && !llm?.required) return undefined;

  try {
    return await llm.generateJson(input);
  } catch (error) {
    if (llm?.required) throw error;
    return undefined;
  }
}
