import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestPlanItem } from '../planners/testPlan.js';
import type { WorkspaceHandle } from '../workspace/workspaceManager.js';
import type { ActionResult } from './actionResult.js';
import { RunnerRegistry, type ActionRunner, type ExecutionContext } from './runnerRegistry.js';

test('registry dispatches browser actions by kind instead of case ID and seals once', async () => {
  let seals = 0;
  const calls: TestPlanItem[] = [];
  const browser: ActionRunner = {
    async run(item): Promise<ActionResult> {
      calls.push(item);
      return resultFor(item, 'passed');
    },
  };
  const workspace = fakeWorkspace(() => { seals += 1; });
  const registry = new RunnerRegistry({ browser });
  const item = browserItem('RECALL-BROWSER-001');

  const [first, second] = await Promise.all([
    registry.execute(item, context(workspace)),
    registry.execute({ ...item, id: 'ANY-OTHER-ID' }, context(workspace)),
  ]);

  assert.equal(first.id, 'RECALL-BROWSER-001');
  assert.equal(second.id, 'ANY-OTHER-ID');
  assert.equal(calls.length, 2);
  assert.equal(seals, 1);
});

test('registry converts runner throws into stable redacted failures', async () => {
  const secret = 'registry-secret';
  const registry = new RunnerRegistry({
    native: { run: async () => { throw new Error(`spawn broke ${secret}`); } },
  });

  const result = await registry.execute(nativeItem(), context(fakeWorkspace(), { API_TOKEN: secret }));

  assert.equal(result.status, 'failed');
  assert.equal(result.category, 'environment');
  assert.equal(result.reason, 'Action runner could not be started.');
  assert(!JSON.stringify(result).includes(secret));
});

test('registry defensively skips an unknown action kind without invoking a runner', async () => {
  const item = { ...nativeItem(), action: { kind: 'future' } } as unknown as TestPlanItem;
  const result = await new RunnerRegistry({}).execute(item, context(fakeWorkspace()));
  assert.equal(result.status, 'skipped');
  assert.equal(result.category, 'unknown');
  assert.equal(result.reason, 'No runner is registered for this action kind.');
});

function resultFor(item: TestPlanItem, status: ActionResult['status']): ActionResult {
  return { id: item.id, title: item.title, risk: item.risk.level, status, evidence: {} };
}

function context(workspace: WorkspaceHandle, diagnosticEnv: Record<string, string | undefined> = {}): ExecutionContext {
  return { workspace, evidenceRoot: workspace.generatedDir, allowedOrigins: [], networkPolicy: { allowPrivate: false }, diagnosticEnv };
}

function fakeWorkspace(markExecutionStarted: () => void = () => undefined): WorkspaceHandle {
  return {
    rootDir: '/tmp/workspace', repoDir: '/tmp/workspace/repo', headDir: '/tmp/workspace/head',
    generatedDir: '/tmp/workspace/generated', revisions: Object.freeze({ head: 'a'.repeat(40) }),
    source: { type: 'file', repoRoot: '/tmp/workspace/head' }, resolveGenerated: () => '/tmp/workspace/generated/x',
    preflightGenerated: async () => '/tmp/workspace/generated/x', removeGenerated: async () => undefined,
    markExecutionStarted, writeGenerated: async () => '/tmp/workspace/generated/x', cleanup: async () => undefined,
  };
}

function nativeItem(): TestPlanItem {
  return {
    id: 'NATIVE-001', title: 'native', comparison: 'head-only', risk: { level: 'high', reason: 'risk' },
    source: 'diff', oracle: 'exit code', evidence: [], timeoutMs: 1_000,
    action: { kind: 'native', command: { bin: 'node', args: [], cwd: '.', envKeys: [] }, expectedExitCode: 0 },
  };
}

function browserItem(id: string): TestPlanItem {
  return {
    id, title: 'browser', comparison: 'head-only', risk: { level: 'high', reason: 'risk' },
    source: 'diff', oracle: 'visible', evidence: [], timeoutMs: 1_000,
    action: { kind: 'browser', baseUrl: 'https://example.test', routeMocks: [], steps: [{ op: 'goto', path: '/' }] },
  };
}
