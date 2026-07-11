import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import type { GenerateJsonInput, JsonLlmClient, LlmConfig } from '../llm/types.js';
import { safeGenerateJson } from '../llm/safeGenerate.js';
import type { AgentRuntime } from './agentRuntime.js';
import type { CodeBuddyAcpRuntimeConfig } from './codeBuddyAcpConfig.js';
import { DisabledRuntime } from './disabledRuntime.js';
import { OpenAiRuntime, OpenAiRuntimeError } from './openAiRuntime.js';
import { asJsonLlmClient, createAgentRuntime } from './runtimeFactory.js';

const resultSchema = z.object({ summary: z.string(), score: z.number() });

const enabledLlmConfig: LlmConfig = {
  provider: 'deepseek',
  enabled: true,
  required: false,
  baseUrl: 'https://api.example.test',
  apiKey: 'sk-runtime-test',
  model: 'test-model',
  timeoutMs: 1_000,
};

function jsonClient(
  generate: (input: GenerateJsonInput<typeof resultSchema>) => Promise<unknown>,
): JsonLlmClient {
  return {
    enabled: true,
    required: false,
    generateJson: generate as JsonLlmClient['generateJson'],
  };
}

test('DisabledRuntime advertises no prompting and rejects structured generation', async () => {
  const runtime = new DisabledRuntime();

  assert.deepEqual(await runtime.connect(), { loadSession: false, prompt: false });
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

test('DisabledRuntime cancel and dispose are idempotent no-ops', async () => {
  const runtime = new DisabledRuntime();

  await runtime.cancel('first');
  await runtime.cancel('second');
  await runtime.dispose();
  await runtime.dispose();
});

test('OpenAiRuntime preserves schema and value and emits one bounded message event', async () => {
  let received: GenerateJsonInput<typeof resultSchema> | undefined;
  const runtime = new OpenAiRuntime(jsonClient(async (input) => {
    received = input;
    return { summary: 'ok', score: 7 };
  }));

  const firstCapabilities = await runtime.connect();
  const secondCapabilities = await runtime.connect();
  const input = {
    task: 'change-analysis',
    systemPrompt: 'Return JSON.',
    userPrompt: 'Analyze the change.',
    schema: resultSchema,
  };
  const result = await runtime.generateStructured(input);

  assert.equal(firstCapabilities, secondCapabilities);
  assert.deepEqual(firstCapabilities, { loadSession: false, prompt: true });
  assert.equal(received?.schema, resultSchema);
  assert.deepEqual(received, input);
  assert.deepEqual(result.value, { summary: 'ok', score: 7 });
  assert.equal(result.rawText, '{"summary":"ok","score":7}');
  assert.equal(result.sessionId, undefined);
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0]?.type, 'message');
  assert.ok(result.events[0] && 'text' in result.events[0]);
  assert.ok(result.events[0].text.length <= 256);
  assert.ok(Number.isFinite(Date.parse(result.events[0].at)));
});

test('OpenAiRuntime rejects undefined results with a task-specific error', async () => {
  const runtime = new OpenAiRuntime(jsonClient(async () => undefined));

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

test('OpenAiRuntime enforces the requested schema for injected clients', async () => {
  const runtime = new OpenAiRuntime(jsonClient(async () => ({ summary: 42, score: 'invalid' })));

  await assert.rejects(
    () => runtime.generateStructured({
      task: 'schema-check',
      systemPrompt: 'system',
      userPrompt: 'user',
      schema: resultSchema,
    }),
    (error) => error instanceof OpenAiRuntimeError && /schema-check/.test(error.message),
  );
});

test('OpenAiRuntime normalizes non-JSON-serializable parsed values as sanitized task errors', async () => {
  const apiKey = 'sk-serialization-secret';
  const privateBody = 'private serialization response body';
  const nonSerializableSchema = z.object({
    marker: z.string(),
    count: z.string(),
  }).transform(({ marker, count }) => ({ marker, count: BigInt(count) }));
  const runtime = new OpenAiRuntime(jsonClient(async () => ({
    marker: `${apiKey} ${privateBody}`,
    count: '3',
  })), { diagnosticEnv: { LLM_API_KEY: apiKey } });

  await assert.rejects(
    () => runtime.generateStructured({
      task: 'serialization-check',
      systemPrompt: 'system',
      userPrompt: 'user',
      schema: nonSerializableSchema,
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
  }), { diagnosticEnv: { LLM_API_KEY: apiKey } });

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
      assert.ok(error.message.length < responseBody.length);
      assert.match(error.message, /\[REDACTED\]|\[truncated\]/);
      return true;
    },
  );
});

test('OpenAiRuntime cancellation is an idempotent no-op and does not claim to abort HTTP work', async () => {
  let resolveRequest!: (value: { summary: string; score: number }) => void;
  const request = new Promise<{ summary: string; score: number }>((resolve) => {
    resolveRequest = resolve;
  });
  const runtime = new OpenAiRuntime(jsonClient(async () => request));
  const turn = runtime.generateStructured({
    task: 'pending-request',
    systemPrompt: 'system',
    userPrompt: 'user',
    schema: resultSchema,
  });

  await runtime.cancel('stop');
  await runtime.cancel('stop again');
  await runtime.dispose();
  await runtime.dispose();
  resolveRequest({ summary: 'completed', score: 1 });

  assert.deepEqual((await turn).value, { summary: 'completed', score: 1 });
});

test('createAgentRuntime returns an injected CodeBuddy ACP runtime with resolved process config', () => {
  let received: CodeBuddyAcpRuntimeConfig | undefined;
  const fakeAcp = runtimeStub('codebuddy-acp');
  const runtime = createAgentRuntime({
    mode: 'codebuddy-acp',
    required: true,
    cwd: '/tmp/diffguard-project',
    timeoutMs: 456,
    codebuddy: { command: '/opt/bin/codebuddy', args: ['--acp'] },
  }, {
    env: { DIFFGUARD_TEST_ENV: 'safe' },
    acpLimits: { maxStructuredOutputBytes: 2_048, maxEventCount: 3, maxEventBytes: 4_096 },
  }, {
    createCodeBuddyRuntime(config) {
      received = config;
      return fakeAcp;
    },
  });

  assert.equal(runtime, fakeAcp);
  assert.equal(runtime.kind, 'codebuddy-acp');
  assert.deepEqual(received, {
    command: '/opt/bin/codebuddy',
    args: ['--acp'],
    cwd: '/tmp/diffguard-project',
    timeoutMs: 456,
    env: { DIFFGUARD_TEST_ENV: 'safe' },
    maxStructuredOutputBytes: 2_048,
    maxEventCount: 3,
    maxEventBytes: 4_096,
  });
});

test('createAgentRuntime returns API and disabled runtimes without spawning ACP', () => {
  const api = createAgentRuntime({
    mode: 'openai-compatible',
    required: false,
    cwd: '/tmp/project',
    timeoutMs: 1_000,
  }, {
    llmConfig: enabledLlmConfig,
    llmClient: jsonClient(async () => ({ summary: 'ok', score: 1 })),
  }, {
    createCodeBuddyRuntime() {
      throw new Error('must not spawn CodeBuddy');
    },
  });
  const disabled = createAgentRuntime({
    mode: 'disabled',
    required: false,
    cwd: '/tmp/project',
    timeoutMs: 1_000,
  });

  assert.equal(api.kind, 'openai-compatible');
  assert.equal(disabled.kind, 'disabled');
});

test('createAgentRuntime uses the injected JSON client factory with the resolved LLM config', () => {
  let received: LlmConfig | undefined;
  const fakeClient = jsonClient(async () => ({ summary: 'ok', score: 1 }));
  const runtime = createAgentRuntime({
    mode: 'openai-compatible',
    required: true,
    cwd: '/tmp/project',
    timeoutMs: 1_000,
  }, { llmConfig: enabledLlmConfig }, {
    createJsonLlmClient(config) {
      received = config;
      return fakeClient;
    },
  });

  assert.equal(runtime.kind, 'openai-compatible');
  assert.equal(received, enabledLlmConfig);
});

test('createAgentRuntime fails fast for missing explicit ACP and API configuration', () => {
  assert.throws(
    () => createAgentRuntime({
      mode: 'codebuddy-acp',
      required: true,
      cwd: '/tmp/project',
      timeoutMs: 1_000,
    }),
    /CodeBuddy ACP runtime requires resolved codebuddy configuration/,
  );
  assert.throws(
    () => createAgentRuntime({
      mode: 'openai-compatible',
      required: true,
      cwd: '/tmp/project',
      timeoutMs: 1_000,
    }),
    /OpenAI-compatible runtime requires resolved LLM configuration/,
  );
});

test('asJsonLlmClient preserves enabled and required and returns structured values', async () => {
  const enabled = asJsonLlmClient(new OpenAiRuntime(jsonClient(async () => ({ summary: 'adapter', score: 9 }))), {
    required: true,
  });
  const disabled = asJsonLlmClient(new DisabledRuntime(), { required: false });

  assert.equal(enabled.enabled, true);
  assert.equal(enabled.required, true);
  assert.deepEqual(await enabled.generateJson({
    task: 'adapter-test',
    systemPrompt: 'system',
    userPrompt: 'user',
    schema: resultSchema,
  }), { summary: 'adapter', score: 9 });
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.required, false);
});

test('asJsonLlmClient keeps auto fallback and explicit required rethrow semantics', async () => {
  const failingRuntime = runtimeStub('openai-compatible', async () => {
    throw new Error('runtime failure');
  });
  const input = {
    task: 'fallback-test',
    systemPrompt: 'system',
    userPrompt: 'user',
    schema: resultSchema,
  };

  assert.equal(await safeGenerateJson(asJsonLlmClient(failingRuntime, { required: false }), input), undefined);
  await assert.rejects(
    () => safeGenerateJson(asJsonLlmClient(failingRuntime, { required: true }), input),
    /runtime failure/,
  );
  await assert.rejects(
    () => safeGenerateJson(asJsonLlmClient(new DisabledRuntime(), { required: true }), input),
    /Agent runtime is disabled for task fallback-test/,
  );
});

function runtimeStub(
  kind: AgentRuntime['kind'],
  generateStructured: AgentRuntime['generateStructured'] = async (input) => ({
    value: input.schema.parse({ summary: 'stub', score: 0 }),
    rawText: '{"summary":"stub","score":0}',
    events: [],
  }),
): AgentRuntime {
  return {
    kind,
    async connect() {
      return { loadSession: false, prompt: kind !== 'disabled' };
    },
    generateStructured,
    async cancel() {},
    async dispose() {},
  };
}
