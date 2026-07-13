import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decide, runWorkflow, type WorkflowDependencies } from './workflow.js';
import type { WorkflowInput } from '../types.js';
import type { AgentRuntime } from '../runtime/agentRuntime.js';
import type { WorkspaceHandle } from '../workspace/workspaceManager.js';
import type { TestPlan } from '../planners/testPlan.js';
import { z } from 'zod';

test('decide blocks only PR-attributable high-risk failures', () => {
  assert.equal(decide([{ risk: 'high', status: 'failed', failureCategory: 'test' }]), '不建议合并');
  assert.equal(decide([{ risk: 'high', status: 'failed', failureCategory: 'business' }]), '不建议合并');
});

test('decide requires human confirmation for baseline or environment high-risk failures', () => {
  assert.equal(decide([{ risk: 'high', status: 'failed', failureCategory: 'baseline' }]), '需要人工确认');
  assert.equal(decide([{ risk: 'high', status: 'failed', failureCategory: 'environment' }]), '需要人工确认');
});

test('generic workflow writes all bounded artifacts and always disposes runtime/workspace', async () => {
  const outDir = await mkdtemp('/tmp/diffguard-task9-');
  let cleanupCalls = 0;
  let disposeCalls = 0;
  const workspace = fakeWorkflowWorkspace(() => { cleanupCalls += 1; });
  const runtime = fakeWorkflowRuntime(() => { disposeCalls += 1; });
  const input: WorkflowInput = {
    diffPath: 'change.diff', contractPath: 'auto', mode: 'execute', llmMode: 'off', runtimeMode: 'off', browserMock: 'deny', outDir,
  };
  const plan = genericPlan();
  const dependencies: WorkflowDependencies = {
    collectContext: async () => ({
      diffText: 'diff --git a/src/a.ts b/src/a.ts\n+changed', changedPaths: ['src/a.ts'], rawInput: input,
      source: { type: 'file', url: 'https://user:secret@example.test/pr/1', repoRoot: workspace.headDir },
    }),
    workspaceManager: { prepare: async () => workspace },
    scanRepository: async () => ({ rootDir: workspace.headDir, components: [], commands: [], entrypoints: {}, relevantFiles: [], gaps: [] }),
    resolveDeployContract: async () => ({
      app: { name: 'fixture', repoRoot: workspace.headDir },
      deploy: { type: 'native' },
      healthCheck: { url: 'https://user:secret@example.test/health', timeoutSeconds: 10 },
      entrypoints: { api: { baseUrl: 'https://user:secret@example.test/api' } },
      project: { detection: { enabled: true, packageManager: 'npm', commands: [{ name: 'unit', bin: 'npm', args: ['run', 'test', '--token=obs-secret'], cwd: '.', source: 'package.json#scripts.test' }] } },
      observability: { enabled: true, propagationHeaders: ['x-ai-test-run-id'], logQuery: { token: 'SUPER_SECRET', endpoint: 'https://user:secret@logs.example.test/query' } },
      dependencies: { payments: { mode: 'real', provider: 'vault', baseUrl: 'https://user:secret@payments.example.test' } },
    }),
    createRuntime: () => runtime,
    analyzeChange: async () => ({ summary: 'fixture', riskLevel: 'low', changedFiles: [], impactedApis: [], impactedPages: [], impactedJourneys: [], riskReasons: [] }),
    planGenericTests: async (plannerInput) => {
      await plannerInput.runtime.generateStructured({ task: 'fixture', systemPrompt: '', userPrompt: '', schema: z.object({}) });
      return plan;
    },
    validateTestPlan: () => plan,
    materializeArtifacts: async () => [],
    executeGeneric: async () => [{ id: 'MOCK-001', title: 'mock action', risk: 'low', status: 'passed', evidence: {} }],
  };

  try {
    const result = await runWorkflow(input, dependencies);
    assert.equal(result.decision, '建议合并');
    for (const name of ['run.json', 'test-plan.json', 'agent-events.jsonl', 'permission-audit.jsonl', 'generated-tests.patch', 'junit.xml', 'evidence-bundle.json', 'quality-gate.json', 'report.md', 'report.html']) {
      assert.equal(await exists(join(outDir, name)), true, name);
    }
    assert.equal(cleanupCalls, 1);
    assert.equal(disposeCalls, 1);
    assert.match(await readFile(join(outDir, 'junit.xml'), 'utf8'), /MOCK-001/);
    assert.match(await readFile(join(outDir, 'agent-events.jsonl'), 'utf8'), /fixture event/);
    const evidence = JSON.parse(await readFile(join(outDir, 'evidence-bundle.json'), 'utf8')) as { matrix: Array<{ id: string }>; actionResults: Array<{ id: string }> };
    assert.deepEqual(evidence.matrix.map((item) => item.id), ['MOCK-001']);
    assert.deepEqual(evidence.actionResults.map((item) => item.id), ['MOCK-001']);
    const runText = await readFile(join(outDir, 'run.json'), 'utf8');
    const run = JSON.parse(runText) as {
      runtime: { kind: string; required: boolean; eventCount: number };
      source?: { url?: string };
      contract: { app: { name: string; repoRoot?: string }; entrypoints: { api?: { baseUrl: string } }; healthCheck?: { url: string; timeoutSeconds: number }; observability?: { enabled?: boolean; propagationHeaders?: string[]; logQuery?: unknown }; dependencies?: Record<string, { mode: string; provider?: string; baseUrl?: string }>; project?: { detection?: { commands?: Array<{ name: string; bin: string; args: string[]; cwd: string; source: string }> } } };
    };
    assert.deepEqual(run.runtime, { kind: 'disabled', required: false, eventCount: 1 });
    assert.doesNotMatch(runText, /user:secret|SUPER_SECRET|obs-secret/);
    assert.equal(run.source?.url, 'https://[REDACTED]@example.test/pr/1');
    assert.equal(run.contract.app.repoRoot, '[REDACTED]');
    assert.deepEqual(run.contract.entrypoints.api, { baseUrl: 'https://example.test' });
    assert.deepEqual(run.contract.healthCheck, { url: 'https://example.test', timeoutSeconds: 10 });
    assert.deepEqual(run.contract.observability, { enabled: true, propagationHeaders: ['x-ai-test-run-id'] });
    assert.deepEqual(run.contract.dependencies, { payments: { mode: 'real', provider: 'vault' } });
    assert.deepEqual(run.contract.project?.detection?.commands, [{ name: 'unit', bin: 'npm', args: [], cwd: '.', source: 'package.json#scripts.test' }]);
    const reportText = await readFile(join(outDir, 'report.md'), 'utf8');
    const htmlReportText = await readFile(join(outDir, 'report.html'), 'utf8');
    assert.doesNotMatch(reportText, /user:secret|SUPER_SECRET|obs-secret/);
    assert.doesNotMatch(htmlReportText, /user:secret|SUPER_SECRET|obs-secret/);
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});

test('generic CLI-shaped dry-run accepts the coupon diff with auto contract and writes artifacts', async () => {
  const outDir = await mkdtemp('/tmp/diffguard-cli-task9-');
  const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
  try {
    const result = await runWorkflow({
      diffPath: join(repoRoot, 'examples/pr-diff/coupon-stack.diff'),
      repoRoot,
      contractPath: 'auto',
      mode: 'dry-run',
      llmMode: 'off',
      runtimeMode: 'off',
      browserMock: 'deny',
      outDir,
    });
    assert.ok(result.decision);
    for (const name of ['run.json', 'test-plan.json', 'junit.xml', 'evidence-bundle.json', 'quality-gate.json']) {
      assert.equal(await exists(join(outDir, name)), true, name);
    }
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});

test('generic workflow surfaces cleanup failures instead of returning a merge decision', async () => {
  const outDir = await mkdtemp('/tmp/diffguard-cleanup-task9-');
  const workspace = fakeWorkflowWorkspace(() => { throw new Error('cleanup fixture failure'); });
  const input: WorkflowInput = { contractPath: 'auto', mode: 'execute', llmMode: 'off', runtimeMode: 'off', browserMock: 'deny', outDir };
  const plan = genericPlan();
  const dependencies: WorkflowDependencies = {
    collectContext: async () => ({ diffText: 'diff', changedPaths: [], rawInput: input, source: { type: 'file', repoRoot: workspace.headDir } }),
    workspaceManager: { prepare: async () => workspace },
    scanRepository: async () => ({ rootDir: workspace.headDir, components: [], commands: [], entrypoints: {}, relevantFiles: [], gaps: [] }),
    resolveDeployContract: async () => ({ app: { name: 'fixture', repoRoot: workspace.headDir }, deploy: { type: 'native' }, entrypoints: { api: { baseUrl: 'http://localhost:3000' } } }),
    createRuntime: () => fakeWorkflowRuntime(() => undefined),
    analyzeChange: async () => ({ summary: 'fixture', riskLevel: 'low', changedFiles: [], impactedApis: [], impactedPages: [], impactedJourneys: [], riskReasons: [] }),
    planGenericTests: async () => plan,
    validateTestPlan: () => plan,
    materializeArtifacts: async () => [],
    executeGeneric: async () => [{ id: 'MOCK-001', title: 'mock action', risk: 'low', status: 'passed', evidence: {} }],
  };
  try {
    await assert.rejects(runWorkflow(input, dependencies), /Workflow cleanup failed/);
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});

test('generic workflow keeps a no-command project reportable instead of throwing', async () => {
  const repoRoot = await mkdtemp('/tmp/diffguard-empty-repo-');
  const outDir = await mkdtemp('/tmp/diffguard-empty-report-');
  const diffPath = fileURLToPath(new URL('../../../examples/pr-diff/coupon-stack.diff', import.meta.url));
  try {
    const result = await runWorkflow({
      diffPath, repoRoot, contractPath: 'auto', mode: 'dry-run', llmMode: 'off', runtimeMode: 'off', browserMock: 'deny', outDir,
    });
    assert.equal(result.decision, '需要人工确认');
    assert.match(await readFile(join(outDir, 'quality-gate.json'), 'utf8'), /no-approved-deterministic-command/);
    assert.equal(await exists(join(outDir, 'run.json')), true);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
    await rm(outDir, { recursive: true, force: true });
  }
});

test('required ACP failure still writes an auditable failure report before rethrowing', async () => {
  const outDir = await mkdtemp('/tmp/diffguard-required-runtime-report-');
  const workspace = fakeWorkflowWorkspace(() => undefined);
  const input: WorkflowInput = { contractPath: 'auto', mode: 'execute', llmMode: 'off', runtimeMode: 'off', browserMock: 'deny', outDir };
  const requiredRuntime = {
    kind: 'codebuddy-acp' as const,
    required: true,
    connect: async () => ({ loadSession: false, prompt: false }),
    generateStructured: async () => {
      throw Object.assign(new Error('ACP request failed with status code 500'), {
        events: [{ type: 'error', message: 'ACP request failed with status code 500', at: new Date(0).toISOString() }],
      });
    },
    cancel: async () => undefined,
    dispose: async () => undefined,
  } as unknown as AgentRuntime;
  const dependencies: WorkflowDependencies = {
    collectContext: async () => ({ diffText: 'diff', changedPaths: [], rawInput: input, source: { type: 'file', repoRoot: workspace.headDir } }),
    workspaceManager: { prepare: async () => workspace },
    scanRepository: async () => ({ rootDir: workspace.headDir, components: [], commands: [], entrypoints: {}, relevantFiles: [], gaps: [] }),
    resolveDeployContract: async () => ({ app: { name: 'fixture', repoRoot: workspace.headDir }, deploy: { type: 'native' }, entrypoints: {} }),
    createRuntime: () => requiredRuntime,
    analyzeChange: async () => ({ summary: 'fixture', riskLevel: 'low', changedFiles: [], impactedApis: [], impactedPages: [], impactedJourneys: [], riskReasons: [] }),
  };
  try {
    await assert.rejects(runWorkflow(input, dependencies), /Required agent runtime/);
    for (const name of ['run.json', 'test-plan.json', 'agent-events.jsonl', 'permission-audit.jsonl', 'quality-gate.json', 'report.md', 'report.html']) {
      assert.equal(await exists(join(outDir, name)), true, name);
    }
    const run = JSON.parse(await readFile(join(outDir, 'run.json'), 'utf8')) as { runtime: { kind: string; required: boolean } };
    assert.deepEqual(run.runtime, { kind: 'codebuddy-acp', required: true, eventCount: 1 });
    assert.match(await readFile(join(outDir, 'agent-events.jsonl'), 'utf8'), /status code 500/);
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});

function genericPlan(): TestPlan {
  return {
    version: 1,
    items: [{ id: 'MOCK-001', title: 'mock action', comparison: 'head-only', risk: { level: 'low', reason: 'fixture' }, source: 'diff', oracle: 'mock count', evidence: ['mock-count'], timeoutMs: 1_000, action: { kind: 'mock', journalUrl: 'http://localhost:3000/journal', request: { method: 'POST', path: '/orders' }, assertions: { count: { min: 1 } } } }],
    generatedArtifacts: [{ relativePath: 'tests/fixture.spec.ts', content: 'test("fixture", () => {})', purpose: 'test' }],
    gaps: [],
  };
}

function fakeWorkflowWorkspace(cleanup: () => void): WorkspaceHandle {
  return {
    rootDir: '/tmp/diffguard-fixture', repoDir: '/tmp/diffguard-fixture/repo', headDir: '/tmp/diffguard-fixture/head', generatedDir: '/tmp/diffguard-fixture/generated', revisions: Object.freeze({}), source: { type: 'file', repoRoot: '/tmp/diffguard-fixture/head' },
    resolveGenerated: () => '/tmp/diffguard-fixture/generated/x', preflightGenerated: async () => '/tmp/diffguard-fixture/generated/x', removeGenerated: async () => undefined, markExecutionStarted: () => undefined, writeGenerated: async () => '/tmp/diffguard-fixture/generated/x', cleanup: async () => cleanup(),
  };
}

function fakeWorkflowRuntime(onDispose: () => void): AgentRuntime {
  return { kind: 'disabled', required: false, connect: async () => ({ loadSession: false, prompt: false }), generateStructured: async () => ({ value: {}, rawText: '{}', events: [{ type: 'message', text: 'fixture event', at: new Date(0).toISOString() }] }), cancel: async () => undefined, dispose: async () => onDispose() } as AgentRuntime;
}

async function exists(path: string): Promise<boolean> {
  try { await readFile(path); return true; } catch { return false; }
}
