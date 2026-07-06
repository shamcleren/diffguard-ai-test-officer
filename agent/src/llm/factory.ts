import { LocalCodeAgentJsonClient } from '../codeagent/localCodeAgentClient.js';
import { OpenAICompatibleJsonClient } from './openAiCompatibleClient.js';
import type { z } from 'zod';
import type { JsonLlmClient, LlmConfig } from './types.js';

export function createJsonLlmClient(config: LlmConfig): JsonLlmClient {
  if (!config.enabled) return new DisabledJsonLlmClient(config.required);
  if (config.provider === 'codeagent') return new LocalCodeAgentJsonClient(config);
  return new OpenAICompatibleJsonClient(config);
}

class DisabledJsonLlmClient implements JsonLlmClient {
  readonly enabled = false;

  constructor(readonly required: boolean) {}

  async generateJson<TSchema extends z.ZodTypeAny>(): Promise<z.infer<TSchema> | undefined> {
    if (this.required) throw new Error('LLM is required but no enabled LLM configuration was found.');
    return undefined;
  }
}
