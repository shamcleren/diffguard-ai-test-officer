import assert from 'node:assert/strict';
import { test } from 'node:test';
import { settleWithin } from './acpSessionLifecycle.js';

test('settleWithin rejects with an explicit typed timeout', async () => {
  const startedAt = Date.now();
  await assert.rejects(
    settleWithin(new Promise(() => undefined), 20, 'ACP session close fake-session'),
    (error: unknown) => {
      assert(error instanceof Error);
      assert.equal(error.name, 'AcpSessionRpcTimeoutError');
      assert.match(error.message, /session close fake-session.*timed out after 20ms/i);
      return true;
    },
  );
  assert(Date.now() - startedAt < 200, 'RPC timeout did not settle promptly');
});
