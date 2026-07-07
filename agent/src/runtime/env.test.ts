import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadDotEnvLocalIntoEnv } from './env.js';

test('loadDotEnvLocalIntoEnv loads missing values without overriding existing env', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'diffguard-env-'));
  await writeFile(join(cwd, '.env.local'), [
    'GONGFENG_TOKEN=from-file',
    'LLM_MODEL=from-file-model',
    'EXISTING=from-file',
  ].join('\n'));
  const env: Record<string, string | undefined> = { EXISTING: 'from-process' };

  await loadDotEnvLocalIntoEnv({ cwd, env });

  assert.equal(env.GONGFENG_TOKEN, 'from-file');
  assert.equal(env.LLM_MODEL, 'from-file-model');
  assert.equal(env.EXISTING, 'from-process');
});
