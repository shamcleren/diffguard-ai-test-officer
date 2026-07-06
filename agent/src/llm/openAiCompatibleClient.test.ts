import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { OpenAICompatibleJsonClient } from './openAiCompatibleClient.js';

test('OpenAICompatibleJsonClient posts chat completions and validates JSON content', async () => {
  const calls: Array<{ url: string; body: Record<string, unknown>; authorization?: string }> = [];
  const client = new OpenAICompatibleJsonClient({
    provider: 'deepseek',
    enabled: true,
    baseUrl: 'https://api.deepseek.com/',
    apiKey: 'sk-test',
    model: 'deepseek-v4-pro',
    timeoutMs: 1000,
    required: false,
  }, async (url, init) => {
    calls.push({
      url: String(url),
      body: JSON.parse(String(init?.body)),
      authorization: (init?.headers as Record<string, string>).Authorization,
    });

    return new Response(JSON.stringify({
      choices: [{ message: { content: '{"summary":"ok","riskLevel":"high"}' } }],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  });

  const result = await client.generateJson({
    task: 'change-analysis',
    systemPrompt: 'Return JSON.',
    userPrompt: 'Analyze this diff.',
    schema: z.object({ summary: z.string(), riskLevel: z.enum(['low', 'medium', 'high']) }),
  });

  assert.deepEqual(result, { summary: 'ok', riskLevel: 'high' });
  const call = calls[0];
  assert.ok(call);
  assert.equal(call.url, 'https://api.deepseek.com/chat/completions');
  assert.equal(call.authorization, 'Bearer sk-test');
  assert.equal(call.body.model, 'deepseek-v4-pro');
  const firstMessage = (call.body.messages as Array<Record<string, string>>)[0];
  assert.ok(firstMessage);
  assert.equal(firstMessage.role, 'system');
});
