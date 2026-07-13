import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { decide, runWorkflow, type WorkflowDependencies } from './workflow.js';
import type { WorkflowInput } from '../types.js';
import type { AgentRuntime } from '../runtime/agentRuntime.js';
import type { WorkspaceHandle } from '../workspace/workspaceManager.js';
import type { TestPlan } from '../planners/testPlan.js';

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
      source: { type: 'file', repoRoot: workspace.headDir },
    }),
    workspaceManager: { prepare: async () => workspace },
    scanRepository: async () => ({ rootDir: workspace.headDir, components: [], commands: [], entrypoints: {}, relevantFiles: [], gaps: [] }),
    resolveDeployContract: async () => ({ app: { name: 'fixture', repoRoot: workspace.headDir }, deploy: { type: 'native' }, entrypoints: { api: { baseUrl: 'http://localhost:3000' } } }),
    createRuntime: () => runtime,
    analyzeChange: async () => ({ summary: 'fixture', riskLevel: 'low', changedFiles: [], impactedApis: [], impactedPages: [], impactedJourneys: [], riskReasons: [] }),
    planGenericTests: async () => plan,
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
  return { kind: 'disabled', required: false, connect: async () => ({ loadSession: false, prompt: false }), generateStructured: async () => { throw new Error('not expected'); }, cancel: async () => undefined, dispose: async () => onDispose() } as AgentRuntime;
}

async function exists(path: string): Promise<boolean> {
  try { await readFile(path); return true; } catch { return false; }
}
