import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { z } from 'zod';
import type { CollectedContext } from '../collectors/contextCollector.js';
import type { AgentRuntime, StructuredTurnInput, StructuredTurnResult } from '../runtime/agentRuntime.js';
import type { RepositoryScan } from '../scanners/repositoryScanner.js';
import type { ChangeAnalysis } from '../types.js';
import {
  PR_1684_ANALYSIS,
  PR_1684_CONTEXT,
  PR_1684_RUNTIME_PLAN,
  PR_1684_SCAN,
} from './fixtures/pr1684.js';
import { PLANNER_PROMPT_LIMITS, planGenericTests } from './genericTestPlanPlanner.js';
import type { TestPlan, TestPlanItem } from './testPlan.js';

class SequenceRuntime implements AgentRuntime {
  readonly kind = 'openai-compatible' as const;
  readonly calls: Array<StructuredTurnInput<z.ZodTypeAny>> = [];
  private index = 0;

  constructor(private readonly responses: unknown[], readonly required = false) {}

  async connect() { return { loadSession: false, prompt: true }; }

  async generateStructured<T extends z.ZodTypeAny>(
    input: StructuredTurnInput<T>,
  ): Promise<StructuredTurnResult<z.infer<T>>> {
    this.calls.push(input);
    const response = this.responses[Math.min(this.index, this.responses.length - 1)];
    this.index += 1;
    if (response instanceof Error) throw response;
    const value = input.schema.parse(response);
    return { value, rawText: JSON.stringify(response), events: [] };
  }

  async cancel() {}
  async dispose() {}
}

const BASE_CONTEXT: CollectedContext = {
  diffText: 'diff --git a/src/value.ts b/src/value.ts\n+export const value = 2;',
  requirementText: 'Keep existing behavior.',
  changedPaths: ['src/value.ts'],
  rawInput: {
    contractPath: 'auto', mode: 'dry-run', browserMock: 'deny', outDir: 'reports/test',
  },
  source: { type: 'file', repoRoot: '/repo', baseSha: 'base', headSha: 'head' },
};

const BASE_SCAN: RepositoryScan = {
  rootDir: '/repo',
  components: [{ id: 'web', root: '.', role: 'web', runtime: 'node', framework: 'vue' }],
  commands: [
    { name: 'lint', bin: 'eslint', args: ['src'], cwd: '.', source: 'package.json#scripts.lint' },
    { name: 'typecheck', bin: 'tsc', args: ['--noEmit'], cwd: '.', source: 'package.json#scripts.typecheck' },
    { name: 'unit', bin: 'vitest', args: ['run'], cwd: '.', source: 'package.json#scripts.test' },
    { name: 'build', bin: 'npm', args: ['run', 'build'], cwd: '.', source: 'package.json#scripts.build' },
  ],
  entrypoints: {}, relevantFiles: ['package.json', 'src/value.ts'], gaps: [],
};

const BASE_ANALYSIS: ChangeAnalysis = {
  summary: 'A typed frontend value changed.', riskLevel: 'medium',
  changedFiles: [{
    path: 'src/value.ts', changeType: 'modified', role: 'frontend', risk: 'medium', reason: 'typed frontend change',
  }],
  impactedApis: [], impactedPages: [], impactedJourneys: [], riskReasons: [],
};

function emptyRuntimePlan(): TestPlan {
  return {
    version: 1,
    items: [browserItem('BROWSER-SMOKE', 'Generic feature smoke', 'Visible feature state matches the changed behavior.')],
    generatedArtifacts: [],
    gaps: [],
  };
}

function browserItem(
  id: string,
  title: string,
  oracle: string,
  routeMocks: Extract<TestPlanItem['action'], { kind: 'browser' }>['routeMocks'] = [],
): TestPlanItem {
  return {
    id, title, comparison: 'head-only' as const,
    risk: { level: 'medium' as const, reason: 'Changed user-facing behavior.' },
    source: 'runtime:checkout-evidence', oracle,
    evidence: ['browser-dom' as const, 'browser-screenshot' as const], timeoutMs: 30_000,
    action: {
      kind: 'browser' as const, baseUrl: 'http://127.0.0.1:3000', routeMocks,
      steps: [{ op: 'goto' as const, path: '/' }, { op: 'assertVisible' as const, locator: { by: 'role' as const, value: 'main' } }],
    },
  };
}

test('plans dedicated recall-channel coverage for PR 1684', async () => {
  const runtime = new SequenceRuntime([PR_1684_RUNTIME_PLAN]);
  const plan = await planGenericTests({
    context: PR_1684_CONTEXT, scan: PR_1684_SCAN, changeAnalysis: PR_1684_ANALYSIS,
    runtime, browserMock: 'allow',
  });

  const text = plan.items.map((item) => `${item.title} ${item.oracle}`).join('\n');
  assert.match(text, /最后一个.*不可取消/);
  assert.match(text, /dense-only/);
  assert.match(text, /bm25-only/);
  assert.match(text, /recall_channels/);
  assert.match(text, /query_function/);
  assert.match(text, /RRF/);
  assert.match(text, /100%/);
  assert.match(text, /结果摘要/);
  assert.ok(plan.items.some((item) => item.action.kind === 'native'));
  assert.ok(plan.items.some((item) => item.action.kind === 'browser'));
  assert.ok(plan.items.every((item) => !/^M-00[1-6]$/.test(item.id)));
  assert.ok(!plan.gaps.some((gap) => gap.severity === 'blocking'));
  const prompt = JSON.parse(runtime.calls[0]?.userPrompt ?? '{}') as { riskHints?: string[] };
  assert.ok(prompt.riskHints?.some((hint) => /UI state/.test(hint)));
  assert.ok(prompt.riskHints?.some((hint) => /request payload/.test(hint)));
  assert.ok(prompt.riskHints?.some((hint) => /type contract/.test(hint)));
});

test('keeps safe deterministic native coverage and discloses skipped package-manager commands', async () => {
  const runtime = new SequenceRuntime([new Error('offline')]);
  const plan = await planGenericTests({
    context: BASE_CONTEXT, scan: BASE_SCAN, changeAnalysis: BASE_ANALYSIS, runtime, browserMock: 'deny',
  });

  assert.deepEqual(plan.items.map((item) => item.id), [
    'NATIVE-LINT-ROOT', 'NATIVE-TYPECHECK-ROOT', 'NATIVE-UNIT-ROOT',
  ]);
  assert.ok(plan.items.every((item) => item.action.kind === 'native' && item.comparison === 'base-head'));
  assert.ok(plan.gaps.some((gap) => gap.code === 'unsafe-detected-command' && /build/.test(gap.detail)));
  assert.ok(plan.gaps.some((gap) => gap.code === 'agent-runtime-failed' && gap.severity === 'warning'));
  assert.equal(runtime.calls.length, 1);
});

test('repairs malformed output exactly once and keeps deterministic baseline authoritative', async () => {
  const runtime = new SequenceRuntime([
    { version: 1, items: [{ invented: true }] },
    emptyRuntimePlan(),
  ]);
  const plan = await planGenericTests({
    context: BASE_CONTEXT, scan: BASE_SCAN, changeAnalysis: BASE_ANALYSIS, runtime, browserMock: 'allow',
  });

  assert.equal(runtime.calls.length, 2);
  assert.equal(runtime.calls[1]?.task, 'test-planning-repair');
  assert.ok(plan.items.some((item) => item.id === 'NATIVE-LINT-ROOT'));
  assert.ok(plan.items.some((item) => item.id === 'BROWSER-SMOKE'));
});

test('falls back after the second failure and rethrows only for required runtimes', async () => {
  const malformed = { version: 1, items: [{ invented: true }] };
  const optional = new SequenceRuntime([malformed, malformed]);
  const fallback = await planGenericTests({
    context: BASE_CONTEXT, scan: BASE_SCAN, changeAnalysis: BASE_ANALYSIS, runtime: optional, browserMock: 'deny',
  });
  assert.equal(optional.calls.length, 2);
  assert.ok(fallback.items.every((item) => item.action.kind === 'native'));
  assert.ok(fallback.gaps.some((gap) => gap.code === 'agent-runtime-failed'));

  const required = new SequenceRuntime([malformed, malformed], true);
  await assert.rejects(
    planGenericTests({
      context: BASE_CONTEXT, scan: BASE_SCAN, changeAnalysis: BASE_ANALYSIS, runtime: required, browserMock: 'deny',
    }),
    (error: unknown) => error instanceof Error
      && error.message === 'Required agent runtime could not produce a valid test plan.',
  );
  assert.equal(required.calls.length, 2);
});

test('repairs route mocks denied by policy instead of silently accepting them', async () => {
  const mocked = emptyRuntimePlan();
  const item = mocked.items[0];
  assert.equal(item?.action.kind, 'browser');
  if (item?.action.kind === 'browser') {
    item.action.routeMocks = [{ urlPattern: '**/api/**', status: 200, body: { ok: true } }];
  }
  const runtime = new SequenceRuntime([mocked, emptyRuntimePlan()]);
  const plan = await planGenericTests({
    context: BASE_CONTEXT, scan: BASE_SCAN, changeAnalysis: BASE_ANALYSIS, runtime, browserMock: 'deny',
  });
  assert.equal(runtime.calls.length, 2);
  assert.ok(plan.items.every((entry) => entry.action.kind !== 'browser' || entry.action.routeMocks.length === 0));
});

test('bounds and redacts prompts, runtime additions, duplicate IDs, and repair diagnostics deterministically', async () => {
  const secret = 'sk-live-never-send';
  const context = {
    ...BASE_CONTEXT,
    diffText: `api_key=${secret}\u0000\n${'dense change '.repeat(30_000)}`,
    requirementText: `Authorization: Bearer ${secret}\n${'requirement '.repeat(10_000)}`,
    changedPaths: Array.from({ length: 300 }, (_, index) => `src/${String(index).padStart(3, '0')}.vue`),
  };
  const runtimeItems = Array.from({ length: 30 }, (_, index) => browserItem(
    index < 2 ? 'DUPLICATE-ID' : `BROWSER-${String(index).padStart(2, '0')}`,
    index < 2 ? `Same requirement${index === 0 ? '' : '!!!'}` : `Runtime requirement ${index}`,
    `Executable oracle ${index}`,
  ));
  const planValue = { version: 1 as const, items: runtimeItems, generatedArtifacts: [], gaps: [] };
  const first = new SequenceRuntime([planValue]);
  const second = new SequenceRuntime([planValue]);

  const left = await planGenericTests({ context, scan: BASE_SCAN, changeAnalysis: BASE_ANALYSIS, runtime: first, browserMock: 'allow' });
  const right = await planGenericTests({ context, scan: BASE_SCAN, changeAnalysis: BASE_ANALYSIS, runtime: second, browserMock: 'allow' });

  assert.deepEqual(left, right);
  assert.ok(left.items.length <= 3 + 20);
  assert.equal(new Set(left.items.map((item) => item.id)).size, left.items.length);
  const prompt = first.calls.map((call) => `${call.systemPrompt}\n${call.userPrompt}`).join('\n');
  assert.ok(Buffer.byteLength(prompt, 'utf8') <= PLANNER_PROMPT_LIMITS.totalBytes * first.calls.length);
  assert.doesNotThrow(() => JSON.parse(first.calls[0]?.userPrompt ?? ''));
  assert.doesNotMatch(prompt, new RegExp(secret));
  assert.doesNotMatch(prompt, /\u0000/);

  const crowdedScan: RepositoryScan = {
    ...BASE_SCAN,
    commands: Array.from({ length: 40 }, (_, index) => ({
      name: 'lint' as const, bin: 'eslint',
      args: Array.from({ length: 20 }, (__, argIndex) => `src-${String(index).padStart(2, '0')}-${String(argIndex).padStart(2, '0')}-${'x'.repeat(480)}`),
      cwd: '.', source: `manifest-${String(index).padStart(2, '0')}#lint`,
    })),
  };
  const crowdedRuntime = new SequenceRuntime([planValue]);
  const crowded = await planGenericTests({
    context: BASE_CONTEXT, scan: crowdedScan, changeAnalysis: BASE_ANALYSIS,
    runtime: crowdedRuntime, browserMock: 'allow',
  });
  assert.equal(crowded.items.length, 50);
  assert.ok(crowded.gaps.some((gap) => gap.code === 'deterministic-baseline-truncated'));
  assert.doesNotThrow(() => JSON.parse(crowdedRuntime.calls[0]?.userPrompt ?? ''));
});

test('uses a blocking gap when semantic high-risk requirements lack executable runtime coverage', async () => {
  const runtime = new SequenceRuntime([emptyRuntimePlan()]);
  const plan = await planGenericTests({
    context: PR_1684_CONTEXT, scan: PR_1684_SCAN, changeAnalysis: PR_1684_ANALYSIS,
    runtime, browserMock: 'allow',
  });

  assert.ok(plan.gaps.some((gap) => gap.code === 'high-risk-coverage-missing' && gap.severity === 'blocking'));
  assert.ok(!plan.items.some((item) => /recall_channels|RRF|最后一个/.test(`${item.title} ${item.oracle}`)));
});
