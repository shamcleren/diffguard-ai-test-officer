import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadRuntimeConfig } from './runtimeConfig.js';

test('selects a configured local CodeBuddy ACP runtime explicitly', async () => {
  const command = '/opt/homebrew/bin/codebuddy';
  const config = await loadRuntimeConfig({
    mode: 'codebuddy-acp',
    cwd: '/repo',
    env: { CODEBUDDY_COMMAND: command },
    findExecutable: async (candidate) => candidate === command ? command : undefined,
  });

  assert.deepEqual(config, {
    mode: 'codebuddy-acp',
    required: true,
    cwd: '/repo',
    timeoutMs: 120_000,
    codebuddy: { command, args: ['--acp'] },
  });
});

test('auto uses the API runtime only when CodeBuddy is unavailable and an API key exists', async () => {
  const config = await loadRuntimeConfig({
    mode: 'auto',
    cwd: '/repo',
    env: { LLM_API_KEY: 'configured' },
    findExecutable: async () => undefined,
  });

  assert.deepEqual(config, {
    mode: 'openai-compatible',
    required: false,
    cwd: '/repo',
    timeoutMs: 120_000,
  });
});

test('auto prefers CodeBuddy over an available API runtime', async () => {
  const command = '/usr/local/bin/codebuddy';
  const config = await loadRuntimeConfig({
    mode: 'auto',
    cwd: '/repo',
    env: { LLM_API_KEY: 'configured' },
    findExecutable: async () => command,
  });

  assert.deepEqual(config, {
    mode: 'codebuddy-acp',
    required: false,
    cwd: '/repo',
    timeoutMs: 120_000,
    codebuddy: { command, args: ['--acp'] },
  });
});

test('explicit API mode resolves as required without searching for CodeBuddy', async () => {
  const config = await loadRuntimeConfig({
    mode: 'openai-compatible',
    cwd: '/repo',
    env: {},
    findExecutable: async () => {
      throw new Error('explicit API mode must not search for CodeBuddy');
    },
  });

  assert.deepEqual(config, {
    mode: 'openai-compatible',
    required: true,
    cwd: '/repo',
    timeoutMs: 120_000,
  });
});

test('off produces a disabled deterministic runtime', async () => {
  const config = await loadRuntimeConfig({
    mode: 'off',
    cwd: '/repo',
    env: {},
    findExecutable: async () => {
      throw new Error('off mode must not search for CodeBuddy');
    },
  });

  assert.deepEqual(config, {
    mode: 'disabled',
    required: false,
    cwd: '/repo',
    timeoutMs: 120_000,
  });
});

test('invalid and non-positive runtime timeouts fall back to the default', async () => {
  for (const value of ['invalid', '0', '-1', '1.5']) {
    const config = await loadRuntimeConfig({
      mode: 'off',
      cwd: '/repo',
      env: { AGENT_RUNTIME_TIMEOUT_MS: value },
    });

    assert.equal(config.timeoutMs, 120_000, value);
  }
});

test('a positive integer runtime timeout overrides the default', async () => {
  const config = await loadRuntimeConfig({
    mode: 'off',
    cwd: '/repo',
    env: { AGENT_RUNTIME_TIMEOUT_MS: '45000' },
  });

  assert.equal(config.timeoutMs, 45_000);
});

test('explicit CodeBuddy ACP mode rejects when no executable is available', async () => {
  const command = '/missing/codebuddy';
  await assert.rejects(
    loadRuntimeConfig({
      mode: 'codebuddy-acp',
      cwd: '/repo',
      env: { CODEBUDDY_COMMAND: command },
      findExecutable: async (candidate) => {
        assert.equal(candidate, command);
        return undefined;
      },
    }),
    /CodeBuddy ACP runtime required but codebuddy executable was not found/,
  );
});
