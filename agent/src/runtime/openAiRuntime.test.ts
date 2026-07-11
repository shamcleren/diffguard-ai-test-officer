import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import type { GenerateJsonInput, JsonLlmClient } from '../llm/types.js';
import { DEFAULT_DIAGNOSTIC_MAX_FIELD_CHARS } from './diagnosticSanitizer.js';
import { OpenAiRuntime, OpenAiRuntimeError } from './openAiRuntime.js';

const resultSchema = z.object({ summary: z.string(), score: z.number() });

function jsonClient(
  generate: (input: GenerateJsonInput<z.ZodTypeAny>) => Promise<unknown>,
): JsonLlmClient {
  return {
    enabled: true,
    required: false,
    async generateJson(input) {
      const rawResponse = await generate(input);
      if (rawResponse === undefined) return undefined;
      return input.schema.parse(rawResponse);
    },
  };
}

test('OpenAiRuntime preserves schema and value and emits one bounded message event', async () => {
  let received: GenerateJsonInput<z.ZodTypeAny> | undefined;
  const runtime = new OpenAiRuntime(jsonClient(async (input) => {
    received = input;
    return { summary: 'ok', score: 7 };
  }), { required: false, timeoutMs: 1_000 });

  const firstCapabilities = await runtime.connect();
  const secondCapabilities = await runtime.connect();
  const input = {
    task: 'change-analysis',
    systemPrompt: 'Return JSON.',
    userPrompt: 'Analyze the change.',
    schema: resultSchema,
  };
  const result = await runtime.generateStructured(input);

  assert.deepEqual(firstCapabilities, { loadSession: false, prompt: true });
  assert.deepEqual(secondCapabilities, { loadSession: false, prompt: true });
  assert.equal(Object.isFrozen(firstCapabilities), true);
  assert.equal(runtime.required, false);
  assert.equal(received?.schema, resultSchema);
  assert.equal(received?.task, input.task);
  assert.equal(received?.systemPrompt, input.systemPrompt);
  assert.equal(received?.userPrompt, input.userPrompt);
  assert.equal(received?.signal?.aborted, false);
  assert.deepEqual(result.value, { summary: 'ok', score: 7 });
  assert.equal(result.rawText, '{"score":7,"summary":"ok"}');
  assert.equal(result.sessionId, undefined);
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0]?.type, 'message');
  assert.ok(result.events[0] && 'text' in result.events[0]);
  assert.ok(result.events[0].text.length <= 256);
  assert.ok(Number.isFinite(Date.parse(result.events[0].at)));
});

test('OpenAiRuntime rejects undefined results with a task-specific error', async () => {
  const runtime = new OpenAiRuntime(jsonClient(async () => undefined), { required: false, timeoutMs: 1_000 });

  await assert.rejects(
    () => runtime.generateStructured({
      task: 'missing-result',
      systemPrompt: 'system',
      userPrompt: 'user',
      schema: resultSchema,
    }),
    (error) => error instanceof OpenAiRuntimeError
      && /missing-result/.test(error.message)
      && /no structured result/.test(error.message),
  );
});

test('OpenAiRuntime normalizes non-JSON-serializable values as sanitized task errors', async () => {
  const apiKey = 'sk-serialization-secret';
  const privateBody = 'private serialization response body';
  const schema = z.object({ marker: z.string(), count: z.string() })
    .transform(({ marker, count }) => ({ marker, count: BigInt(count) }));
  const runtime = new OpenAiRuntime(jsonClient(async () => ({
    marker: `${apiKey} ${privateBody}`,
    count: '3',
  })), { required: false, timeoutMs: 1_000, diagnosticEnv: { LLM_API_KEY: apiKey } });

  await assert.rejects(
    () => runtime.generateStructured({
      task: 'serialization-check',
      systemPrompt: 'system',
      userPrompt: 'user',
      schema,
    }),
    (error) => {
      assert.ok(error instanceof OpenAiRuntimeError);
      assert.match(error.message, /serialization-check/);
      assert.doesNotMatch(error.message, /sk-serialization-secret/);
      assert.doesNotMatch(error.message, /private serialization response body/);
      return true;
    },
  );
});

test('OpenAiRuntime sanitizes bounded task-specific API rejection errors', async () => {
  const apiKey = 'sk-sensitive-value';
  const responseBody = 'private-response-body-'.repeat(300);
  const runtime = new OpenAiRuntime(jsonClient(async () => {
    throw new Error(`Authorization: Bearer ${apiKey}\n${responseBody}`);
  }), { required: false, timeoutMs: 1_000, diagnosticEnv: { LLM_API_KEY: apiKey } });

  await assert.rejects(
    () => runtime.generateStructured({
      task: 'security-review',
      systemPrompt: 'system',
      userPrompt: 'user',
      schema: resultSchema,
    }),
    (error) => {
      assert.ok(error instanceof OpenAiRuntimeError);
      assert.match(error.message, /security-review/);
      assert.doesNotMatch(error.message, /sk-sensitive-value/);
      assert.ok(error.message.length <= DEFAULT_DIAGNOSTIC_MAX_FIELD_CHARS);
      assert.match(error.message, /\[REDACTED\]|\[truncated\]/);
      return true;
    },
  );
});

test('OpenAiRuntime cancellation rejects when the client ignores its signal', async () => {
  let requestSignal: AbortSignal | undefined;
  let rejectRequest!: (error: Error) => void;
  const request = new Promise<{ summary: string; score: number }>((_resolve, reject) => {
    rejectRequest = reject;
  });
  const runtime = new OpenAiRuntime(jsonClient(async (input) => {
    requestSignal = input.signal;
    return request;
  }), { required: true, timeoutMs: 1_000, diagnosticEnv: { API_KEY: 'cancel-secret' } });
  const turn = runtime.generateStructured({
    task: 'cancel-ignored', systemPrompt: 'system', userPrompt: 'user', schema: resultSchema,
  });
  const outcome = turn.then(() => 'resolved' as const, (error) => error);

  try {
    const firstCancel = runtime.cancel('Bearer cancel-secret');
    const secondCancel = runtime.cancel('ignored second reason');
    const settled = await Promise.race([
      outcome,
      new Promise<'pending'>((resolve) => setTimeout(() => resolve('pending'), 30)),
    ]);

    assert.ok(settled instanceof OpenAiRuntimeError);
    assert.match(settled.message, /cancel-ignored/);
    assert.match(settled.message, /cancelled/);
    assert.doesNotMatch(settled.message, /cancel-secret/);
    assert.equal(requestSignal?.aborted, true);
    await Promise.all([firstCancel, secondCancel]);
  } finally {
    rejectRequest(new Error('late ignored-client rejection'));
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
});

test('OpenAiRuntime applies its timeout to an ignored-signal client', async () => {
  const runtime = new OpenAiRuntime(jsonClient(async () => new Promise((resolve) => {
    setTimeout(() => resolve({ summary: 'late success', score: 1 }), 50);
  })), { required: false, timeoutMs: 10 });

  await assert.rejects(
    () => runtime.generateStructured({
      task: 'runtime-timeout', systemPrompt: 'system', userPrompt: 'user', schema: resultSchema,
    }),
    (error) => error instanceof OpenAiRuntimeError
      && /runtime-timeout/.test(error.message)
      && /timed out/.test(error.message),
  );
});

test('OpenAiRuntime dispose cancels active work and permanently closes the runtime', async () => {
  let resolveRequest!: (value: { summary: string; score: number }) => void;
  const request = new Promise<{ summary: string; score: number }>((resolve) => {
    resolveRequest = resolve;
  });
  const runtime = new OpenAiRuntime(jsonClient(async () => request), { required: true, timeoutMs: 1_000 });
  const turn = runtime.generateStructured({
    task: 'dispose-active', systemPrompt: 'system', userPrompt: 'user', schema: resultSchema,
  });

  try {
    await runtime.dispose();
    await runtime.dispose();
    await assert.rejects(turn, /disposed/);
    await assert.rejects(() => runtime.connect(), /disposed/);
    await assert.rejects(
      () => runtime.generateStructured({
        task: 'after-dispose', systemPrompt: 'system', userPrompt: 'user', schema: resultSchema,
      }),
      /disposed/,
    );
  } finally {
    resolveRequest({ summary: 'late success', score: 1 });
  }
});
