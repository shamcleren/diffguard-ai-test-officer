import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import type { AgentRuntime } from '../runtime/agentRuntime.js';
import { DisabledRuntime } from '../runtime/disabledRuntime.js';
import { safeGenerateJson } from './safeGenerate.js';
import { asJsonLlmClient } from './runtimeAdapter.js';

const schema = z.object({ summary: z.string() });
const input = { task: 'adapter', systemPrompt: 'system', userPrompt: 'user', schema };

test('pre-aborted adapter request rejects without starting runtime generation', async () => {
  let generationStarted = false;
  const runtime = runtimeStub(false, async () => {
    generationStarted = true;
    return { value: { summary: 'late' }, rawText: '{}', events: [] };
  });
  const client = asJsonLlmClient(runtime);
  const controller = new AbortController();
  controller.abort(new Error('secret abort reason'));

  await assert.rejects(
    () => client.generateJson({ ...input, signal: controller.signal }),
    (error) => error instanceof Error && error.message === 'Agent runtime request aborted.',
  );
  assert.equal(generationStarted, false);
});

test('in-flight adapter abort rejects promptly when runtime ignores generation and cancellation', async () => {
  let cancelReason: string | undefined;
  const runtime = runtimeStub(false, async () => new Promise(() => undefined), (reason) => {
    cancelReason = reason;
    return new Promise(() => undefined);
  });
  const client = asJsonLlmClient(runtime);
  const controller = new AbortController();
  const request = client.generateJson({ ...input, signal: controller.signal });

  controller.abort(new Error('private reason'));
  const outcome = await Promise.race([
    request.then(() => 'resolved', (error) => error),
    new Promise<'pending'>((resolve) => setTimeout(() => resolve('pending'), 30)),
  ]);

  assert.ok(outcome instanceof Error);
  assert.equal(outcome.message, 'Agent runtime request aborted.');
  assert.equal(cancelReason, 'compatibility adapter request aborted');
});

test('adapter abort remains authoritative when runtime cancel throws synchronously', async () => {
  const runtime = runtimeStub(false, async () => new Promise(() => undefined), () => {
    throw new Error('synchronous cancel failure');
  });
  const client = asJsonLlmClient(runtime);
  const controller = new AbortController();
  const request = client.generateJson({ ...input, signal: controller.signal });

  controller.abort();

  await assert.rejects(request, /^Error: Agent runtime request aborted\.$/);
});

test('adapter observes a late runtime rejection after local abort', async () => {
  let rejectGeneration!: (error: Error) => void;
  const generation = new Promise<never>((_resolve, reject) => { rejectGeneration = reject; });
  const runtime = runtimeStub(false, async () => generation);
  const client = asJsonLlmClient(runtime);
  const controller = new AbortController();
  const request = client.generateJson({ ...input, signal: controller.signal });

  controller.abort();
  await assert.rejects(request, /Agent runtime request aborted/);
  rejectGeneration(new Error('late runtime rejection'));
  await new Promise<void>((resolve) => setImmediate(resolve));
});

test('adapter derives enabled and required and returns runtime values', async () => {
  const required = runtimeStub(true, async () => ({
    value: { summary: 'ok' }, rawText: '{"summary":"ok"}', events: [],
  }));
  const enabled = asJsonLlmClient(required);
  const disabled = asJsonLlmClient(new DisabledRuntime());

  assert.equal(enabled.enabled, true);
  assert.equal(enabled.required, true);
  assert.deepEqual(await enabled.generateJson(input), { summary: 'ok' });
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.required, false);
});

test('adapter preserves auto fallback and required rethrow semantics', async () => {
  const auto = runtimeStub(false, async () => { throw new Error('runtime failure'); });
  const required = runtimeStub(true, async () => { throw new Error('runtime failure'); });

  assert.equal(await safeGenerateJson(asJsonLlmClient(auto), input), undefined);
  await assert.rejects(() => safeGenerateJson(asJsonLlmClient(required), input), /runtime failure/);
});

function runtimeStub(
  required: boolean,
  generateStructured: AgentRuntime['generateStructured'],
  cancel: AgentRuntime['cancel'] = async () => undefined,
): AgentRuntime {
  return {
    kind: 'openai-compatible', required,
    async connect() { return { loadSession: false, prompt: true }; },
    generateStructured,
    cancel,
    async dispose() {},
  };
}
