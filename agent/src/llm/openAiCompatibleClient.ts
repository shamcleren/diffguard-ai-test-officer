import type { z } from 'zod';
import type { GenerateJsonInput, JsonLlmClient, LlmConfig } from './types.js';

type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>;

interface ChatCompletionResponse {
  choices?: Array<{ message?: { content?: string | null } }>;
}

export class OpenAICompatibleJsonClient implements JsonLlmClient {
  readonly enabled: boolean;
  readonly required: boolean;
  private readonly fetchImpl: FetchLike;

  constructor(private readonly config: LlmConfig, fetchImpl: FetchLike = fetch) {
    this.enabled = config.enabled;
    this.required = config.required;
    this.fetchImpl = fetchImpl;
  }

  async generateJson<TSchema extends z.ZodTypeAny>(input: GenerateJsonInput<TSchema>): Promise<z.infer<TSchema> | undefined> {
    if (!this.config.enabled) return undefined;
    if (!this.config.baseUrl || !this.config.apiKey || !this.config.model) {
      throw new Error('LLM config is missing baseUrl, apiKey, or model.');
    }

    const response = await this.fetchImpl(new URL('/chat/completions', this.config.baseUrl), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.config.apiKey}`,
        Authorization: `Bearer ${this.config.apiKey}`,
      },
      body: JSON.stringify({
        model: this.config.model,
        messages: [
          { role: 'system', content: `${input.systemPrompt}\n\nReturn only valid JSON. Do not wrap it in Markdown.` },
          { role: 'user', content: input.userPrompt },
        ],
        temperature: input.temperature ?? 0.1,
        stream: false,
        response_format: { type: 'json_object' },
        max_tokens: input.maxTokens ?? 2000,
      }),
      signal: AbortSignal.timeout(this.config.timeoutMs),
    });

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(`LLM request failed for ${input.task}: HTTP ${response.status} ${body.slice(0, 500)}`);
    }

    const payload = await response.json() as ChatCompletionResponse;
    const content = payload.choices?.[0]?.message?.content;
    if (!content) throw new Error(`LLM response for ${input.task} did not include message content.`);

    return input.schema.parse(parseJsonContent(content));
  }
}

function parseJsonContent(content: string): unknown {
  const trimmed = content.trim();
  if (trimmed.startsWith('```')) {
    const fenced = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    return JSON.parse(fenced);
  }
  return JSON.parse(trimmed);
}
