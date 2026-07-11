import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import type { GenerateJsonInput, JsonLlmClient, LlmConfig } from '../llm/types.js';
import type { AgentRuntime } from './agentRuntime.js';
import type { CodeBuddyAcpRuntimeConfig } from './codeBuddyAcpConfig.js';
import { createAgentRuntime } from './runtimeFactory.js';

const schema = z.object({ summary: z.string(), score: z.number() });
const llmConfig: LlmConfig = {
  provider: 'deepseek', enabled: true, required: false,
  baseUrl: 'https://api.example.test', apiKey: 'sk-runtime-test',
  model: 'test-model', timeoutMs: 99,
};

test('factory creates ACP with authoritative policy and process settings', () => {
  let received: CodeBuddyAcpRuntimeConfig | undefined;
  const fake = runtimeStub('codebuddy-acp', true);
  const runtime = createAgentRuntime({
    mode: 'codebuddy-acp', required: true, cwd: '/tmp/project', timeoutMs: 456,
    codebuddy: { command: '/opt/bin/codebuddy', args: ['--acp'] },
  }, {
    env: { SAFE_ENV: '1' },
    acpLimits: { maxStructuredOutputBytes: 2_048, maxEventCount: 3, maxEventBytes: 4_096 },
  }, {
    createCodeBuddyRuntime(config) { received = config; return fake; },
  });

  assert.equal(runtime, fake);
  assert.deepEqual(received, {
    command: '/opt/bin/codebuddy', args: ['--acp'], cwd: '/tmp/project', timeoutMs: 456,
    required: true, env: { SAFE_ENV: '1' }, maxStructuredOutputBytes: 2_048,
    maxEventCount: 3, maxEventBytes: 4_096,
  });
});

test('factory propagates auto and explicit API required policy', () => {
  const client = jsonClient({ summary: 'ok', score: 1 });
  const auto = createAgentRuntime({
    mode: 'openai-compatible', required: false, cwd: '/tmp/project', timeoutMs: 1_000,
  }, { llmClient: client });
  const explicit = createAgentRuntime({
    mode: 'openai-compatible', required: true, cwd: '/tmp/project', timeoutMs: 1_000,
  }, { llmClient: client });
  const disabled = createAgentRuntime({
    mode: 'disabled', required: false, cwd: '/tmp/project', timeoutMs: 1_000,
  });

  assert.equal(auto.kind, 'openai-compatible');
  assert.equal(auto.required, false);
  assert.equal(explicit.required, true);
  assert.equal(disabled.kind, 'disabled');
  assert.equal(disabled.required, false);
});

test('factory overlays runtime required and timeout on default JSON client config', () => {
  let received: LlmConfig | undefined;
  const runtime = createAgentRuntime({
    mode: 'openai-compatible', required: true, cwd: '/tmp/project', timeoutMs: 1_234,
  }, { llmConfig }, {
    createJsonLlmClient(config) { received = config; return jsonClient({ summary: 'ok', score: 1 }); },
  });

  assert.deepEqual(received, { ...llmConfig, required: true, timeoutMs: 1_234 });
  assert.equal(runtime.required, true);
});

test('factory accepts injected API client without LLM config and exact-redacts injected secrets', async () => {
  const runtime = createAgentRuntime({
    mode: 'openai-compatible', required: false, cwd: '/tmp/project', timeoutMs: 321,
  }, {
    llmClient: jsonClient(new Error('failure included sk-injected-secret')),
    diagnosticSecrets: ['sk-injected-secret'],
  });

  await assert.rejects(
    () => runtime.generateStructured({ task: 'injected', systemPrompt: 'system', userPrompt: 'user', schema }),
    (error) => error instanceof Error && !error.message.includes('sk-injected-secret'),
  );
});

test('factory rejects invalid provider and missing mode-specific configuration', () => {
  assert.throws(() => createAgentRuntime({
    mode: 'openai-compatible', required: false, cwd: '/tmp/project', timeoutMs: 1_000,
  }, { llmConfig: { ...llmConfig, provider: 'codeagent', command: '/bin/codeagent' } }), /does not support codeagent/);
  assert.throws(() => createAgentRuntime({
    mode: 'codebuddy-acp', required: true, cwd: '/tmp/project', timeoutMs: 1_000,
  }), /requires resolved codebuddy configuration/);
  assert.throws(() => createAgentRuntime({
    mode: 'openai-compatible', required: true, cwd: '/tmp/project', timeoutMs: 1_000,
  }), /requires resolved LLM configuration or an injected JSON LLM client/);
});

function jsonClient(rawResponse: unknown): JsonLlmClient {
  return {
    enabled: true,
    required: false,
    async generateJson<TSchema extends z.ZodTypeAny>(input: GenerateJsonInput<TSchema>) {
      if (rawResponse instanceof Error) throw rawResponse;
      if (rawResponse === undefined) return undefined;
      return input.schema.parse(rawResponse);
    },
  };
}

function runtimeStub(
  kind: AgentRuntime['kind'],
  required: boolean,
): AgentRuntime {
  const generateStructured: AgentRuntime['generateStructured'] = async (input) => ({
    value: input.schema.parse({ summary: 'stub', score: 0 }),
    rawText: '{"score":0,"summary":"stub"}', events: [],
  });
  return {
    kind, required,
    async connect() { return { loadSession: false, prompt: kind !== 'disabled' }; },
    generateStructured,
    async cancel() {},
    async dispose() {},
  };
}
