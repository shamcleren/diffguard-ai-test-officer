import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { CodeBuddyAcpRuntime } from './codeBuddyAcpRuntime.js';
import { loadRuntimeConfig } from './runtimeConfig.js';

/**
 * This is deliberately opt-in. A skipped test is evidence that the local
 * CodeBuddy executable/configuration was not supplied; it must never be
 * replaced by a fake ACP process or a deterministic pass.
 */
test('live CodeBuddy ACP returns a schema-valid test plan', { timeout: 180_000 }, async (t) => {
  if (process.env.DIFFGUARD_LIVE_CODEBUDDY !== '1') {
    t.skip('set DIFFGUARD_LIVE_CODEBUDDY=1 to run the live ACP smoke test');
    return;
  }

  let runtimeConfig;
  try {
    runtimeConfig = await loadRuntimeConfig({
      mode: 'codebuddy-acp',
      cwd: process.cwd(),
      env: process.env,
    });
  } catch (error) {
    t.skip(`CodeBuddy executable/configuration unavailable: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }

  if (runtimeConfig.mode !== 'codebuddy-acp' || !runtimeConfig.codebuddy) {
    t.skip('CodeBuddy ACP executable/configuration unavailable');
    return;
  }

  const runtime = new CodeBuddyAcpRuntime({
    ...runtimeConfig.codebuddy,
    cwd: runtimeConfig.cwd,
    timeoutMs: runtimeConfig.timeoutMs,
    required: true,
  });
  t.after(() => runtime.dispose());

  let result;
  try {
    result = await runtime.generateStructured({
      task: 'health-check',
      systemPrompt: 'Return only JSON matching the requested schema. Do not use tools.',
      userPrompt: 'Return {"status":"ok"}.',
      schema: z.object({ status: z.literal('ok') }),
    });
  } catch (error) {
    throw new Error(
      `live CodeBuddy ACP smoke failed (runtime/authentication/ACP): ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  assert.deepEqual(result.value, { status: 'ok' });
});
