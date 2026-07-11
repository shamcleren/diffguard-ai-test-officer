import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { LocalCodeAgentJsonClient } from './localCodeAgentClient.js';

test('LocalCodeAgentJsonClient terminates its child and classifies external aborts', async () => {
  const client = new LocalCodeAgentJsonClient({
    provider: 'codeagent',
    enabled: true,
    required: false,
    timeoutMs: 40,
    command: '/bin/sleep 5',
  });
  const controller = new AbortController();
  const request = client.generateJson({
    task: 'local-abort',
    systemPrompt: 'system',
    userPrompt: 'user',
    schema: z.object({ summary: z.string() }),
    signal: controller.signal,
  });

  controller.abort(new Error('secret abort reason'));

  await assert.rejects(request, (error) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, 'Local codeagent request aborted for local-abort.');
    assert.doesNotMatch(error.message, /secret abort reason/);
    return true;
  });
});
