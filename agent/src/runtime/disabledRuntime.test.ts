import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { DEFAULT_DIAGNOSTIC_MAX_FIELD_CHARS } from './diagnosticSanitizer.js';
import { DisabledRuntime } from './disabledRuntime.js';

const resultSchema = z.object({ summary: z.string(), score: z.number() });

test('DisabledRuntime advertises no prompting and rejects structured generation', async () => {
  const runtime = new DisabledRuntime();

  assert.equal(runtime.required, false);
  assert.deepEqual(await runtime.connect(), { loadSession: false, prompt: false });
  assert.equal(Object.isFrozen(await runtime.connect()), true);
  await assert.rejects(
    () => runtime.generateStructured({
      task: 'risk-review',
      systemPrompt: 'system',
      userPrompt: 'user',
      schema: z.object({ summary: z.string() }),
    }),
    /Agent runtime is disabled for task risk-review/,
  );
});

test('DisabledRuntime sanitizes and bounds secret-bearing task names', async () => {
  const runtime = new DisabledRuntime();
  const hugeTask = `Authorization: Bearer disabled-secret ${'x'.repeat(10_000)}`;

  await assert.rejects(
    () => runtime.generateStructured({
      task: hugeTask,
      systemPrompt: 'system',
      userPrompt: 'user',
      schema: resultSchema,
    }),
    (error) => {
      assert.ok(error instanceof Error);
      assert.doesNotMatch(error.message, /disabled-secret/);
      assert.ok(error.message.length <= DEFAULT_DIAGNOSTIC_MAX_FIELD_CHARS);
      return true;
    },
  );
});

test('DisabledRuntime cancel and dispose are idempotent no-ops', async () => {
  const runtime = new DisabledRuntime();

  await runtime.cancel('first');
  await runtime.cancel('second');
  await runtime.dispose();
  await runtime.dispose();
});
