import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { OpenAiRuntime } from '../runtime/openAiRuntime.js';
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

test('OpenAICompatibleJsonClient owns schema parsing when adapted to OpenAiRuntime', async () => {
  let preprocessRuns = 0;
  let transformRuns = 0;
  const schema = z.object({
    count: z.preprocess((value) => {
      preprocessRuns += 1;
      return value;
    }, z.coerce.number()),
    label: z.string().default('default-label'),
  }).transform((value) => {
    transformRuns += 1;
    return { ...value, transformed: true as const };
  });
  const client = new OpenAICompatibleJsonClient({
    provider: 'deepseek',
    enabled: true,
    baseUrl: 'https://api.deepseek.com/',
    apiKey: 'sk-test',
    model: 'deepseek-v4-pro',
    timeoutMs: 1_000,
    required: false,
  }, async () => new Response(JSON.stringify({
    choices: [{ message: { content: '{"count":"7"}' } }],
  }), { status: 200, headers: { 'content-type': 'application/json' } }));
  const runtime = new OpenAiRuntime(client, { required: false, timeoutMs: 1_000 });

  const result = await runtime.generateStructured({
    task: 'transform-once',
    systemPrompt: 'Return JSON.',
    userPrompt: 'Transform.',
    schema,
  });

  assert.deepEqual(result.value, { count: 7, label: 'default-label', transformed: true });
  assert.equal(preprocessRuns, 1);
  assert.equal(transformRuns, 1);
});

test('OpenAICompatibleJsonClient combines and clearly classifies an external abort', async () => {
  const apiKey = 'sk-abort-secret';
  let fetchSignal: AbortSignal | undefined;
  const client = new OpenAICompatibleJsonClient({
    provider: 'deepseek',
    enabled: true,
    baseUrl: 'https://api.deepseek.com/',
    apiKey,
    model: 'deepseek-v4-pro',
    timeoutMs: 30,
    required: false,
  }, async (_url, init) => {
    fetchSignal = init?.signal ?? undefined;
    return new Promise<Response>((_resolve, reject) => {
      fetchSignal?.addEventListener('abort', () => reject(fetchSignal?.reason), { once: true });
    });
  });
  const controller = new AbortController();
  const request = client.generateJson({
    task: 'abort-test',
    systemPrompt: 'system',
    userPrompt: 'user',
    schema: z.object({ summary: z.string() }),
    signal: controller.signal,
  });

  controller.abort(new Error(`Authorization: Bearer ${apiKey}`));

  await assert.rejects(request, (error) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, 'LLM request aborted for abort-test.');
    assert.doesNotMatch(error.message, /sk-abort-secret/);
    return true;
  });
  assert.equal(fetchSignal?.aborted, true);
});
