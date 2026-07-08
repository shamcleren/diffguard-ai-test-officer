import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { OpenAICompatibleJsonClient } from './openAiCompatibleClient.js';

test('OpenAICompatibleJsonClient posts chat completions and validates JSON content', async () => {
  const calls: Array<{ url: string; body: Record<string, unknown>; headers: Record<string, string> }> = [];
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
      headers: init?.headers as Record<string, string>,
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
  assert.equal(call.headers.Authorization, 'Bearer sk-test');
  assert.equal(call.headers.authorization, undefined);
  assert.equal(call.body.model, 'deepseek-v4-pro');
  const firstMessage = (call.body.messages as Array<Record<string, string>>)[0];
  assert.ok(firstMessage);
  assert.equal(firstMessage.role, 'system');
  assert.ok(firstMessage.content);
  assert.match(firstMessage.content, /single JSON object parseable by JSON\.parse/);
  assert.match(firstMessage.content, /Do not include raw line breaks inside string values/);
});

test('OpenAICompatibleJsonClient wraps transport failures with task name', async () => {
  const client = new OpenAICompatibleJsonClient({
    provider: 'deepseek',
    enabled: true,
    baseUrl: 'https://api.deepseek.com/',
    apiKey: 'sk-test',
    model: 'deepseek-v4-pro',
    timeoutMs: 1000,
    required: true,
  }, async () => {
    throw new Error('timeout');
  });

  await assert.rejects(
    () => client.generateJson({
      task: 'change-analysis',
      systemPrompt: 'Return JSON.',
      userPrompt: 'Analyze this diff.',
      schema: z.object({ summary: z.string() }),
    }),
    /LLM request failed for change-analysis: timeout/,
  );
});
