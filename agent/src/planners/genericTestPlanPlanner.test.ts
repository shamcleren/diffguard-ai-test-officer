import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import type { z } from 'zod';
import type { CollectedContext } from '../collectors/contextCollector.js';
import type { AgentRuntime, StructuredTurnInput, StructuredTurnResult } from '../runtime/agentRuntime.js';
import type { RepositoryScan } from '../scanners/repositoryScanner.js';
import type { ChangeAnalysis } from '../types.js';
import {
  PR_1684_ANALYSIS,
  PR_1684_CONTEXT,
  PR_1684_EVIDENCE_PATHS,
  PR_1684_HEAD_FILE_EXCERPTS,
  PR_1684_QUERY_ENDPOINT,
  PR_1684_QUERY_URL,
  PR_1684_RUNTIME_PLAN,
  PR_1684_SCAN,
  PR_1684_WEB_BASE_URL,
} from './fixtures/pr1684.js';
import { PLANNER_PROMPT_LIMITS, planGenericTests } from './genericTestPlanPlanner.js';
import type { TestPlan, TestPlanItem } from './testPlan.js';
import { validateTestPlan } from './testPlanValidator.js';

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

let pr1684HeadDir = '';
let pr1684BaseDir = '';

before(async () => {
  pr1684HeadDir = await mkdtemp(join(tmpdir(), 'pr1684-head-'));
  pr1684BaseDir = await mkdtemp(join(tmpdir(), 'pr1684-base-'));
  await mkdir(join(pr1684BaseDir, 'src/frontend/website'), { recursive: true });
  for (const [path, content] of Object.entries(PR_1684_HEAD_FILE_EXCERPTS)) {
    const target = join(pr1684HeadDir, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, 'utf8');
  }
});

after(async () => {
  if (pr1684HeadDir) await rm(pr1684HeadDir, { recursive: true, force: true });
  if (pr1684BaseDir) await rm(pr1684BaseDir, { recursive: true, force: true });
});

function pr1684EvidenceInput() {
  return {
    workspace: {
      headDir: pr1684HeadDir,
      revisions: { head: PR_1684_CONTEXT.source?.headSha as string },
    },
    evidencePaths: PR_1684_EVIDENCE_PATHS,
  };
}

test('plans dedicated recall-channel coverage from the exact PR head workspace', async () => {
  const runtime = new SequenceRuntime([PR_1684_RUNTIME_PLAN]);
  const plan = await planGenericTests({
    context: PR_1684_CONTEXT, scan: PR_1684_SCAN, changeAnalysis: PR_1684_ANALYSIS,
    runtime, browserMock: 'allow', webBaseUrl: PR_1684_WEB_BASE_URL,
    ...pr1684EvidenceInput(),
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
  const prompt = JSON.parse(runtime.calls[0]?.userPrompt ?? '{}') as {
    riskHints?: string[];
    semanticContract?: Array<{ code?: string; description?: string }>;
  };
  assert.ok(prompt.riskHints?.some((hint) => /UI state/.test(hint)));
  assert.ok(prompt.riskHints?.some((hint) => /request payload/.test(hint)));
  assert.ok(prompt.riskHints?.some((hint) => /type contract/.test(hint)));
  assert.ok(prompt.semanticContract?.some((entry) => entry.code === 'ordered-number-ranges' && entry.description));
  assert.equal(PR_1684_CONTEXT.source?.title, 'feat: 知识库前端支持 recall_channels 多选召回通道（BM25 词法） --story=135931166');
  assert.equal(PR_1684_CONTEXT.source?.baseRef, 'develop');
  assert.equal(PR_1684_CONTEXT.source?.baseSha, 'cc3b276153f41131a0721476226520f4293f230d');
  assert.equal(PR_1684_CONTEXT.source?.headRef, 'dev/1070093903135931166-kb-frontend-bm25');
  assert.equal(PR_1684_CONTEXT.source?.headSha, '7fa9be41159280bbd2d63b3a93dc4d2bbd031df4');
  assert.equal(PR_1684_CONTEXT.changedPaths.length, 18);
  assert.match(PR_1684_CONTEXT.diffText, /语义检索|BM25 词法/);
  assert.match(PR_1684_CONTEXT.diffText, /rrf_weights|query_function/);
  assert.equal(PR_1684_QUERY_ENDPOINT, '/api/proxy/bkaidev/resource/knowledgebase/v1/knowledgebase/query/');
  assert.equal(PR_1684_QUERY_URL, 'http://127.0.0.1:3000/api/proxy/bkaidev/resource/knowledgebase/v1/knowledgebase/query/');
  assert.doesNotMatch(PR_1684_CONTEXT.diffText, /routerPath|queryEndpoint/);
  const checkoutClips = Object.values(PR_1684_HEAD_FILE_EXCERPTS).join('\n');
  assert.match(checkoutClips, /agent-develop[\s\S]*knowledgebase-search/);
  assert.match(checkoutClips, /apiPrefix[\s\S]*knowledgebase\/query/);

  const recallItems = plan.items.filter((item) => item.source.startsWith('requirement:recall-'));
  assert.equal(recallItems.length, 5);
  assert.equal(new Set(recallItems.map((item) => item.id)).size, 5);
  for (const item of recallItems) {
    assert.equal(item.action.kind, 'browser');
    assert.equal(item.risk.level, 'high');
    assert.ok(item.evidence.some((entry) => entry === 'browser-dom' || entry === 'browser-request'));
  }
  const actions = Object.fromEntries(recallItems.map((item) => [item.source, item.action]));
  const last = actions['requirement:recall-last-channel'];
  assert.ok(last?.kind === 'browser' && last.steps.some((step) => step.op === 'click')
    && last.steps.some((step) => step.op === 'assertText' && /语义检索/.test(step.value)));
  const states = actions['requirement:recall-state-modes'];
  assert.ok(states?.kind === 'browser' && states.steps.filter((step) => step.op === 'click').length === 2);
  assert.ok(states?.kind === 'browser' && states.steps.filter((step) => step.op === 'assertText').length >= 3);
  const payloadAction = actions['requirement:recall-payload-mapping'];
  assert.deepEqual(payloadAction?.kind === 'browser'
    ? payloadAction.steps.filter((step) => step.op === 'assertRequestJson').map((step) => step.path).sort()
    : [], ['/query_function', '/query_function', '/query_function', '/recall_channels', '/recall_channels', '/recall_channels']);
  const rrf = actions['requirement:recall-rrf-weights'];
  assert.ok(rrf?.kind === 'browser' && rrf.steps.filter((step) => step.op === 'fill').length === 1);
  assert.ok(rrf?.kind === 'browser' && rrf.steps.some((step) => step.op === 'assertVisible') && rrf.steps.some((step) => step.op === 'assertHidden'));
  const summary = actions['requirement:recall-result-summary'];
  assert.ok(summary?.kind === 'browser' && summary.steps.some((step) => step.op === 'click') && summary.steps.some((step) => step.op === 'assertText'));

  const contract = (JSON.parse(runtime.calls[0]?.userPrompt ?? '{}') as { outputContract?: Record<string, unknown> }).outputContract as {
    $schema?: string; type?: string; additionalProperties?: boolean;
    properties?: { items?: { items?: { properties?: { action?: { oneOf?: unknown[]; discriminator?: unknown } } } } };
    $defs?: { browserStep?: { oneOf?: unknown[] }; generatedArtifact?: { required?: string[]; additionalProperties?: boolean } };
    required?: string[];
  };
  assert.match(contract.$schema ?? '', /json-schema/);
  assert.equal(contract.type, 'object');
  assert.equal(contract.additionalProperties, false);
  assert.equal(contract.properties?.items?.items?.properties?.action?.oneOf?.length, 4);
  assert.ok(contract.properties?.items?.items?.properties?.action?.discriminator);
  assert.ok((contract.$defs?.browserStep?.oneOf?.length ?? 0) >= 7);
  assert.equal(contract.$defs?.generatedArtifact?.additionalProperties, false);
  assert.ok(contract.$defs?.generatedArtifact?.required?.includes('relativePath'));
  assert.deepEqual(contract.required, ['version', 'items', 'generatedArtifacts', 'gaps']);
});

test('PR 1684 planner output satisfies the Task 6 execution policy with absolute trusted request URLs', async () => {
  const plan = await planGenericTests({
    context: PR_1684_CONTEXT,
    scan: PR_1684_SCAN,
    changeAnalysis: PR_1684_ANALYSIS,
    runtime: new SequenceRuntime([PR_1684_RUNTIME_PLAN]),
    browserMock: 'allow',
    webBaseUrl: PR_1684_WEB_BASE_URL,
    ...pr1684EvidenceInput(),
  });

  const validated = validateTestPlan(plan, {
    scan: PR_1684_SCAN,
    baseRoot: pr1684BaseDir,
    headRoot: pr1684HeadDir,
    browserMocks: 'allow',
    allowedEnvKeys: [],
    allowedOrigins: [new URL(PR_1684_WEB_BASE_URL).origin],
    allowPrivateNetworkOrigins: true,
  });
  assert.equal(validated.items.length, plan.items.length);
  assert.equal(validated.items.filter((item) => item.source.startsWith('requirement:recall-')).length, 5);
  for (const item of validated.items) {
    if (item.action.kind !== 'browser') continue;
    for (const route of item.action.routeMocks) assert.equal(route.urlPattern, PR_1684_QUERY_URL);
    for (const step of item.action.steps) {
      if (step.op === 'assertRequestJson') assert.equal(step.urlPattern, PR_1684_QUERY_URL);
    }
  }
});

test('accepts SHA-256 revision-bound PR context and rejects URL patterns outside its trusted origin', async () => {
  const sha256 = 'a'.repeat(64);
  const context = structuredClone(PR_1684_CONTEXT);
  assert.ok(context.source);
  context.source.headSha = sha256;
  const accepted = await planGenericTests({
    context,
    scan: PR_1684_SCAN,
    changeAnalysis: PR_1684_ANALYSIS,
    runtime: new SequenceRuntime([PR_1684_RUNTIME_PLAN]),
    browserMock: 'allow',
    webBaseUrl: PR_1684_WEB_BASE_URL,
    workspace: { headDir: pr1684HeadDir, revisions: { head: sha256 } },
    evidencePaths: PR_1684_EVIDENCE_PATHS,
  });
  assert.equal(accepted.gaps.some((gap) => gap.severity === 'blocking'), false);

  for (const urlPattern of [
    '/api/proxy/query/',
    'https://evil.example/api/proxy/query/',
    `${PR_1684_QUERY_URL}?unexpected=true`,
    `${PR_1684_QUERY_URL}#unexpected`,
    PR_1684_QUERY_URL.replace('http://', 'http://user@'),
  ]) {
    const candidate = mutateRecallPlan('RECALL-PAYLOAD-MAPPING', (item) => {
      if (item.action.kind !== 'browser') return;
      item.action.routeMocks = item.action.routeMocks.map((route) => ({ ...route, urlPattern }));
      item.action.steps = item.action.steps.map((step) => step.op === 'assertRequestJson'
        ? { ...step, urlPattern }
        : step);
    });
    const rejected = await planGenericTests({
      context: PR_1684_CONTEXT,
      scan: PR_1684_SCAN,
      changeAnalysis: PR_1684_ANALYSIS,
      runtime: new SequenceRuntime([candidate, candidate]),
      browserMock: 'allow',
      webBaseUrl: PR_1684_WEB_BASE_URL,
      ...pr1684EvidenceInput(),
    });
    assert.ok(rejected.gaps.some((gap) => gap.code === 'high-risk-coverage-missing' && gap.severity === 'blocking'));
  }
});

test('rejects a trusted browser base URL with leading or trailing whitespace before URL parsing', async () => {
  for (const webBaseUrl of [` ${PR_1684_WEB_BASE_URL}`, `${PR_1684_WEB_BASE_URL} `]) {
    await assert.rejects(planGenericTests({
      context: PR_1684_CONTEXT,
      scan: PR_1684_SCAN,
      changeAnalysis: PR_1684_ANALYSIS,
      runtime: new SequenceRuntime([PR_1684_RUNTIME_PLAN]),
      browserMock: 'allow',
      webBaseUrl,
      ...pr1684EvidenceInput(),
    }), /trusted browser base URL/i);
  }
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
    webBaseUrl: 'http://127.0.0.1:3000',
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

test('creates a safe manual-confirmation plan when no deterministic command exists', async () => {
  const runtime = new SequenceRuntime([new Error('offline')]);
  const plan = await planGenericTests({
    context: BASE_CONTEXT,
    scan: { ...BASE_SCAN, commands: [], components: [] },
    changeAnalysis: { ...BASE_ANALYSIS, riskLevel: 'high' },
    runtime,
    browserMock: 'deny',
  });
  assert.equal(plan.items.length, 0);
  assert.ok(plan.gaps.some((gap) => gap.code === 'no-approved-deterministic-command' && gap.severity === 'blocking'));
  assert.ok(plan.gaps.some((gap) => gap.code === 'agent-runtime-failed' && gap.severity === 'blocking'));

  const required = new SequenceRuntime([new Error('offline')], true);
  await assert.rejects(
    planGenericTests({
      context: BASE_CONTEXT,
      scan: { ...BASE_SCAN, commands: [], components: [] },
      changeAnalysis: { ...BASE_ANALYSIS, riskLevel: 'high' },
      runtime: required,
      browserMock: 'deny',
    }),
    /Required agent runtime could not produce a valid test plan/,
  );
});

test('marks an empty successful runtime candidate as blocking instead of allowing zero-evidence approval', async () => {
  const runtime = new SequenceRuntime([{ version: 1, items: [], generatedArtifacts: [], gaps: [] }]);
  const plan = await planGenericTests({
    context: BASE_CONTEXT,
    scan: { ...BASE_SCAN, commands: [], components: [] },
    changeAnalysis: BASE_ANALYSIS,
    runtime,
    browserMock: 'deny',
  });

  assert.equal(plan.items.length, 0);
  assert.ok(plan.gaps.some((gap) => gap.code === 'empty-test-plan' && gap.severity === 'blocking'));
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
    webBaseUrl: 'http://127.0.0.1:3000',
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

  const left = await planGenericTests({ context, scan: BASE_SCAN, changeAnalysis: BASE_ANALYSIS, runtime: first, browserMock: 'allow', webBaseUrl: 'http://127.0.0.1:3000' });
  const right = await planGenericTests({ context, scan: BASE_SCAN, changeAnalysis: BASE_ANALYSIS, runtime: second, browserMock: 'allow', webBaseUrl: 'http://127.0.0.1:3000' });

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
    runtime: crowdedRuntime, browserMock: 'allow', webBaseUrl: 'http://127.0.0.1:3000',
  });
  assert.equal(crowded.items.length, 50);
  assert.ok(crowded.gaps.some((gap) => gap.code === 'deterministic-baseline-truncated'));
  assert.doesNotThrow(() => JSON.parse(crowdedRuntime.calls[0]?.userPrompt ?? ''));
});

test('uses a blocking gap when semantic high-risk requirements lack executable runtime coverage', async () => {
  const runtime = new SequenceRuntime([emptyRuntimePlan()]);
  const plan = await planGenericTests({
    context: PR_1684_CONTEXT, scan: PR_1684_SCAN, changeAnalysis: PR_1684_ANALYSIS,
    runtime, browserMock: 'allow', webBaseUrl: PR_1684_WEB_BASE_URL,
    ...pr1684EvidenceInput(),
  });

  assert.ok(plan.gaps.some((gap) => gap.code === 'high-risk-coverage-missing' && gap.severity === 'blocking'));
  assert.ok(!plan.items.some((item) => /recall_channels|RRF|最后一个/.test(`${item.title} ${item.oracle}`)));
});

test('does not accept keyword-rich but non-executable recall claims or untrusted browser origins', async () => {
  const claims = [
    ['recall-last-channel', '最后一个不可取消', '最后一个不可取消'],
    ['recall-state-modes', 'dense-only bm25-only mixed', 'dense-only bm25-only mixed'],
    ['recall-payload-mapping', 'recall_channels query_function', 'recall_channels query_function'],
    ['recall-rrf-weights', 'RRF mixed 互补 100%', 'RRF mixed 互补 100%'],
    ['recall-result-summary', '结果摘要匹配选择通道', '结果摘要匹配选择通道'],
  ] as const;
  const shallow = {
    version: 1 as const,
    items: claims.map(([requirement, title, oracle], index) => ({
      ...browserItem(`RECALL-CLAIM-${index}`, title, oracle),
      risk: { level: 'high' as const, reason: 'Claimed high-risk coverage without executable steps.' },
      source: `requirement:${requirement}`,
      evidence: ['browser-dom' as const, 'browser-request' as const],
    })),
    generatedArtifacts: [], gaps: [],
  };
  const claimed = new SequenceRuntime([shallow, shallow]);
  const fallback = await planGenericTests({
    context: PR_1684_CONTEXT, scan: PR_1684_SCAN, changeAnalysis: PR_1684_ANALYSIS,
    runtime: claimed, browserMock: 'allow', webBaseUrl: PR_1684_WEB_BASE_URL,
    ...pr1684EvidenceInput(),
  });
  assert.equal(claimed.calls.length, 2);
  assert.ok(fallback.gaps.some((gap) => gap.code === 'high-risk-coverage-missing' && gap.severity === 'blocking'));
  assert.ok(fallback.items.every((item) => item.action.kind === 'native'));

  const untrusted = new SequenceRuntime([PR_1684_RUNTIME_PLAN, PR_1684_RUNTIME_PLAN]);
  const noOrigin = await planGenericTests({
    context: PR_1684_CONTEXT, scan: PR_1684_SCAN, changeAnalysis: PR_1684_ANALYSIS,
    runtime: untrusted, browserMock: 'allow', ...pr1684EvidenceInput(),
  });
  assert.ok(noOrigin.gaps.some((gap) => gap.code === 'high-risk-coverage-missing' && gap.severity === 'blocking'));

  const mediumUntrusted = new SequenceRuntime([emptyRuntimePlan(), emptyRuntimePlan()]);
  const mediumNoOrigin = await planGenericTests({
    context: BASE_CONTEXT, scan: BASE_SCAN, changeAnalysis: BASE_ANALYSIS,
    runtime: mediumUntrusted, browserMock: 'allow',
  });
  assert.ok(mediumNoOrigin.gaps.some((gap) => gap.code === 'trusted-browser-origin-missing' && gap.severity === 'blocking'));
});

test('blocks generic high-risk runtime gaps and repairs wrapped provider validation errors once', async () => {
  const highAnalysis: ChangeAnalysis = {
    ...BASE_ANALYSIS, riskLevel: 'high', riskReasons: ['Authorization behavior changed.'],
  };
  const unavailable = new SequenceRuntime([new Error('offline')]);
  const fallback = await planGenericTests({
    context: BASE_CONTEXT, scan: BASE_SCAN, changeAnalysis: highAnalysis, runtime: unavailable, browserMock: 'deny',
  });
  assert.ok(fallback.gaps.some((gap) => gap.code === 'agent-runtime-failed' && gap.severity === 'blocking'));
  const uncovered = new SequenceRuntime([emptyRuntimePlan(), emptyRuntimePlan()]);
  const uncoveredPlan = await planGenericTests({
    context: BASE_CONTEXT, scan: BASE_SCAN, changeAnalysis: highAnalysis,
    runtime: uncovered, browserMock: 'allow', webBaseUrl: 'http://127.0.0.1:3000',
  });
  assert.equal(uncovered.calls.length, 2);
  assert.ok(uncoveredPlan.gaps.some((gap) => gap.code === 'high-risk-coverage-missing' && gap.severity === 'blocking'));

  const wrapped = new SequenceRuntime([
    new Error('OpenAI-compatible API task test-planning failed: response was not valid schema JSON'),
    emptyRuntimePlan(),
  ]);
  const repaired = await planGenericTests({
    context: BASE_CONTEXT, scan: BASE_SCAN, changeAnalysis: BASE_ANALYSIS,
    runtime: wrapped, browserMock: 'allow', webBaseUrl: 'http://127.0.0.1:3000',
  });
  assert.equal(wrapped.calls.length, 2);
  assert.equal(wrapped.calls[1]?.task, 'test-planning-repair');
  assert.ok(repaired.items.some((item) => item.id === 'BROWSER-SMOKE'));
  const repair = JSON.parse(wrapped.calls[1]?.userPrompt ?? '{}') as {
    errors?: Array<{ path?: string; code?: string; expected?: string }>;
    outputContract?: { $schema?: string };
    semanticContract?: Array<{ code?: string; description?: string }>;
  };
  assert.ok(repair.errors?.some((issue) => issue.path === '$'
    && issue.code === 'invalid_schema_or_canonical_test_plan' && Boolean(issue.expected)));
  assert.match(repair.outputContract?.$schema ?? '', /json-schema/);
  assert.ok(repair.semanticContract?.some((entry) => entry.code === 'canonical-plain-json' && entry.description));
});

test('requires revision-bound checkout evidence before accepting recall browser semantics', async () => {
  const runtime = new SequenceRuntime([PR_1684_RUNTIME_PLAN, PR_1684_RUNTIME_PLAN]);
  const spoofedInput = {
    context: PR_1684_CONTEXT,
    scan: PR_1684_SCAN,
    changeAnalysis: PR_1684_ANALYSIS,
    runtime,
    browserMock: 'allow' as const,
    webBaseUrl: PR_1684_WEB_BASE_URL,
    checkoutEvidence: {
      revision: PR_1684_CONTEXT.source?.headSha,
      relevantFileClips: Object.entries(PR_1684_HEAD_FILE_EXCERPTS).map(([path, content]) => ({ path, content })),
    },
  };
  const plan = await planGenericTests(spoofedInput);

  assert.equal(runtime.calls.length, 2);
  assert.ok(plan.gaps.some((gap) => gap.code === 'trusted-checkout-evidence-unavailable' && gap.severity === 'blocking'));
  assert.ok(plan.gaps.some((gap) => gap.code === 'high-risk-coverage-missing' && gap.severity === 'blocking'));
  assert.ok(plan.items.every((item) => item.action.kind === 'native'));
});

test('revision mismatch and checkout read failures become blocking gaps', async () => {
  for (const evidenceInput of [
    {
      workspace: { headDir: pr1684HeadDir, revisions: { head: '0'.repeat(40) } },
      evidencePaths: PR_1684_EVIDENCE_PATHS,
    },
    {
      workspace: { headDir: pr1684HeadDir, revisions: { head: PR_1684_CONTEXT.source?.headSha as string } },
      evidencePaths: [...PR_1684_EVIDENCE_PATHS, 'missing/file.ts'],
    },
  ]) {
    const runtime = new SequenceRuntime([PR_1684_RUNTIME_PLAN, PR_1684_RUNTIME_PLAN]);
    const plan = await planGenericTests({
      context: PR_1684_CONTEXT, scan: PR_1684_SCAN, changeAnalysis: PR_1684_ANALYSIS,
      runtime, browserMock: 'allow', webBaseUrl: PR_1684_WEB_BASE_URL, ...evidenceInput,
    });
    assert.ok(plan.gaps.some((gap) => gap.code === 'trusted-checkout-evidence-unavailable' && gap.severity === 'blocking'));
    assert.ok(plan.gaps.some((gap) => gap.code === 'high-risk-coverage-missing' && gap.severity === 'blocking'));
  }
});

test('rejects RRF coverage that omits the dense-only hidden state', async () => {
  const missingDenseHidden = mutateRecallPlan('RECALL-RRF-WEIGHTS', (item) => {
    if (item.action.kind === 'browser') item.action.steps.splice(1, 1);
  });
  const runtime = new SequenceRuntime([missingDenseHidden, missingDenseHidden]);
  const plan = await planGenericTests({
    context: PR_1684_CONTEXT,
    scan: PR_1684_SCAN,
    changeAnalysis: PR_1684_ANALYSIS,
    runtime,
    browserMock: 'allow',
    webBaseUrl: PR_1684_WEB_BASE_URL,
    ...pr1684EvidenceInput(),
  });

  assert.ok(plan.gaps.some((gap) => gap.code === 'high-risk-coverage-missing' && gap.severity === 'blocking'));
});

test('rejects adversarial recall plans that use unordered or unrelated browser evidence', async () => {
  const adversarialPlans: Array<[string, TestPlan]> = [
    ['only the dense-only RRF hidden state is asserted', mutateRecallPlan('RECALL-RRF-WEIGHTS', (item) => {
      if (item.action.kind === 'browser') item.action.steps = item.action.steps.slice(0, 2);
    })],
    ['the dense-only hidden assertion is duplicated', mutateRecallPlan('RECALL-RRF-WEIGHTS', (item) => {
      if (item.action.kind === 'browser') item.action.steps.splice(2, 0, structuredClone(item.action.steps[1]!));
    })],
    ['the bm25-only hidden assertion is missing', mutateRecallPlan('RECALL-RRF-WEIGHTS', (item) => {
      if (item.action.kind === 'browser') item.action.steps.pop();
    })],
    ['the final transition clicks the wrong channel', mutateRecallPlan('RECALL-RRF-WEIGHTS', (item) => {
      if (item.action.kind !== 'browser') return;
      item.action.steps[7] = { op: 'click', locator: { by: 'text', value: 'BM25 词法检索' } };
    })],
    ['the complementary weight is numerically wrong', mutateRecallPlan('RECALL-RRF-WEIGHTS', (item) => {
      if (item.action.kind !== 'browser') return;
      item.action.steps[6] = { op: 'assertText', locator: { by: 'text', value: 'BM25 词法检索' }, value: '50%' };
    })],
    ['an extra RRF visible assertion is inserted', mutateRecallPlan('RECALL-RRF-WEIGHTS', (item) => {
      if (item.action.kind !== 'browser') return;
      item.action.steps.splice(4, 0, { op: 'assertVisible', locator: { by: 'text', value: 'RRF 融合权重' } });
    })],
    ['the slider fill happens before mixed visibility', mutateRecallPlan('RECALL-RRF-WEIGHTS', (item) => {
      if (item.action.kind !== 'browser') return;
      const visible = item.action.steps[3]!;
      item.action.steps[3] = item.action.steps[4]!;
      item.action.steps[4] = visible;
    })],
    ['the weight assertions are reversed', mutateRecallPlan('RECALL-RRF-WEIGHTS', (item) => {
      if (item.action.kind !== 'browser') return;
      const dense = item.action.steps[5]!;
      item.action.steps[5] = item.action.steps[6]!;
      item.action.steps[6] = dense;
    })],
    ['correct route appears only after the semantic interaction', mutateRecallPlan('RECALL-LAST-CHANNEL', (item) => {
      if (item.action.kind !== 'browser') return;
      item.action.steps = [
        { op: 'goto', path: '/untrusted/other-page' },
        { op: 'click', locator: { by: 'text', value: '语义检索' } },
        { op: 'assertText', locator: { by: 'label', value: '检索方式' }, value: '语义检索' },
        { op: 'goto', path: '/agent-develop/knowledgebase-search' },
      ];
    })],
    ['a broad unrelated route mock is attached to DOM-only coverage', mutateRecallPlan('RECALL-RRF-WEIGHTS', (item) => {
      if (item.action.kind !== 'browser') return;
      item.action.routeMocks = [{ urlPattern: '**/*', status: 200, body: { copied: 'RRF' } }];
    })],
    ['unrelated click and body text for last-channel protection', mutateRecallPlan('RECALL-LAST-CHANNEL', (item) => {
      if (item.action.kind !== 'browser') return;
      item.action.steps = [
        { op: 'goto', path: '/agent-develop/knowledgebase-search' },
        { op: 'click', locator: { by: 'text', value: 'unrelated control' } },
        { op: 'assertText', locator: { by: 'css', value: 'body' }, value: 'unrelated control' },
      ];
    })],
    ['unrelated clicks and prewritten state words', mutateRecallPlan('RECALL-STATE-MODES', (item) => {
      if (item.action.kind !== 'browser') return;
      item.action.steps = [
        { op: 'goto', path: '/agent-develop/knowledgebase-search' },
        { op: 'assertText', locator: { by: 'css', value: 'body' }, value: 'dense-only' },
        { op: 'assertText', locator: { by: 'css', value: 'body' }, value: 'bm25-only' },
        { op: 'assertText', locator: { by: 'css', value: 'body' }, value: 'dense bm25 mixed' },
        { op: 'click', locator: { by: 'text', value: 'unrelated one' } },
        { op: 'click', locator: { by: 'text', value: 'unrelated two' } },
        { op: 'click', locator: { by: 'text', value: 'unrelated three' } },
      ];
    })],
    ['wrong endpoint and dense plus mixed mapping', mutateRecallPlan('RECALL-PAYLOAD-MAPPING', (item) => {
      if (item.action.kind !== 'browser') return;
      item.action.steps = [
        { op: 'goto', path: '/agent-develop/knowledgebase-search' },
        { op: 'assertRequestJson', urlPattern: '/wrong/query/', path: '/recall_channels', equals: ['dense'] },
        { op: 'assertRequestJson', urlPattern: '/wrong/query/', path: '/query_function', equals: 'mixed' },
      ];
    })],
    ['body copy masquerading as ordered RRF interaction', mutateRecallPlan('RECALL-RRF-WEIGHTS', (item) => {
      if (item.action.kind !== 'browser') return;
      item.action.steps = [
        { op: 'goto', path: '/agent-develop/knowledgebase-search' },
        { op: 'click', locator: { by: 'text', value: 'unrelated control' } },
        { op: 'assertVisible', locator: { by: 'css', value: 'body RRF' } },
        { op: 'click', locator: { by: 'text', value: 'another unrelated control' } },
        { op: 'fill', locator: { by: 'css', value: 'body RRF' }, value: '60' },
        { op: 'assertText', locator: { by: 'css', value: 'body dense' }, value: '60%' },
        { op: 'assertText', locator: { by: 'css', value: 'body bm25' }, value: '40%' },
        { op: 'assertHidden', locator: { by: 'css', value: 'body RRF' } },
      ];
    })],
    ['settings text masquerading as result summary', mutateRecallPlan('RECALL-RESULT-SUMMARY', (item) => {
      if (item.action.kind !== 'browser') return;
      item.action.steps = [
        { op: 'goto', path: '/agent-develop/knowledgebase-search' },
        { op: 'click', locator: { by: 'text', value: 'BM25 词法检索' } },
        { op: 'assertText', locator: { by: 'label', value: '检索方式' }, value: '语义检索 + BM25 词法检索' },
      ];
    })],
  ];

  for (const [label, candidate] of adversarialPlans) {
    const runtime = new SequenceRuntime([candidate, candidate]);
    const plan = await planGenericTests({
      context: PR_1684_CONTEXT,
      scan: PR_1684_SCAN,
      changeAnalysis: PR_1684_ANALYSIS,
      runtime,
      browserMock: 'allow',
      webBaseUrl: PR_1684_WEB_BASE_URL,
      ...pr1684EvidenceInput(),
    });
    assert.ok(
      plan.gaps.some((gap) => gap.code === 'high-risk-coverage-missing' && gap.severity === 'blocking'),
      label,
    );
  }
});

function mutateRecallPlan(id: string, mutate: (item: TestPlanItem) => void): TestPlan {
  const candidate = structuredClone(PR_1684_RUNTIME_PLAN);
  const item = candidate.items.find((entry) => entry.id === id);
  assert.ok(item, `fixture item ${id} exists`);
  mutate(item);
  return candidate;
}
