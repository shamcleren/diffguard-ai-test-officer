import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadLlmConfig } from './config.js';

test('loadLlmConfig defaults to DeepSeek-compatible settings from .env.local', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'diffguard-llm-'));
  await writeFile(join(cwd, '.env.local'), 'DEEPSEEK_API_KEY=sk-test\n');

  const config = await loadLlmConfig({ cwd, env: {} });

  assert.equal(config.enabled, true);
  assert.equal(config.provider, 'deepseek');
  assert.equal(config.baseUrl, 'https://api.deepseek.com');
  assert.equal(config.model, 'deepseek-v4-pro');
  assert.equal(config.timeoutMs, 120_000);
  assert.equal(config.apiKey, 'sk-test');
});

test('loadLlmConfig prefers DeepSeek-specific key over generic OpenAI key', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'diffguard-llm-key-'));
  await writeFile(join(cwd, '.env.local'), [
    'OPENAI_API_KEY=sk-openai',
    'DEEPSEEK_API_KEY=sk-deepseek',
  ].join('\n'));

  const config = await loadLlmConfig({ cwd, env: {} });

  assert.equal(config.apiKey, 'sk-deepseek');
});

test('loadLlmConfig can be disabled explicitly', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'diffguard-llm-off-'));
  await writeFile(join(cwd, '.env.local'), 'OPENAI_API_KEY=sk-test\n');

  const config = await loadLlmConfig({ cwd, env: { LLM_ENABLED: 'false' } });

  assert.equal(config.enabled, false);
  assert.equal(config.apiKey, undefined);
});
