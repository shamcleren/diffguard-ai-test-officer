import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestPlanItem } from '../planners/testPlan.js';
import type { CommandResult, CommandSpec } from '../workspace/commandRunner.js';
import type { WorkspaceHandle, WorkspaceRevision } from '../workspace/workspaceManager.js';
import type { ExecutionSandbox, ExecutionSandboxProvider } from './executionSandbox.js';
import {
  DockerSandboxedCommandExecutor,
  NativeActionRunner,
  type SandboxedCommandExecutor,
  type TrustedEnvResolver,
} from './nativeActionRunner.js';
import type { ExecutionContext } from './runnerRegistry.js';

test('native runner attributes base pass and head failure to the PR', async () => {
  const fixture = nativeFixture({ base: command(0), head: command(1, 'head failure') });
  const result = await fixture.runner.run(nativeItem('base-head'), fixture.context);
  assert.equal(result.status, 'failed');
  assert.equal(result.category, 'test');
  assert.equal(result.base?.exitCode, 0);
  assert.equal(result.head?.exitCode, 1);
  assert.deepEqual(fixture.provider.created, ['base', 'head']);
  assert.deepEqual(fixture.provider.cleaned.sort(), ['base', 'head']);
});

test('native runner classifies identical dual failures as baseline and distinct failures as test', async () => {
  const baseline = nativeFixture({ base: command(1, 'same'), head: command(1, 'same') });
  assert.equal((await baseline.runner.run(nativeItem('base-head'), baseline.context)).category, 'baseline');

  const regression = nativeFixture({ base: command(1, 'old'), head: command(2, 'new') });
  assert.equal((await regression.runner.run(nativeItem('base-head'), regression.context)).category, 'test');
});

test('native runner fails closed before sandbox creation when isolation capabilities are missing', async () => {
  const fixture = nativeFixture({ head: command(0) }, { networkIsolation: false });
  const result = await fixture.runner.run(nativeItem('head-only'), fixture.context);
  assert.equal(result.status, 'not_run');
  assert.equal(result.category, 'environment');
  assert.match(result.reason ?? '', /isolation/i);
  assert.deepEqual(fixture.provider.created, []);
});

test('native runner rejects portable absolute cwd paths before command execution', async () => {
  let executions = 0;
  const fixture = nativeFixture({ head: command(0) }, undefined, undefined, async () => {
    executions += 1;
    return command(0);
  });
  const item = nativeItem('head-only');
  item.action = {
    ...(item.action as Extract<TestPlanItem['action'], { kind: 'native' }>),
    command: { ...(item.action as Extract<TestPlanItem['action'], { kind: 'native' }>).command, cwd: 'C:\\escape' },
  };
  const result = await fixture.runner.run(item, fixture.context);
  assert.equal(result.status, 'not_run');
  assert.equal(result.category, 'environment');
  assert.equal(executions, 0);
});

test('native runner resolves only approved env keys and never inherits process secrets', async () => {
  const oldSecret = process.env.DIFFGUARD_UNREQUESTED_SECRET;
  process.env.DIFFGUARD_UNREQUESTED_SECRET = 'must-not-leak';
  try {
    const seen: Array<Record<string, string>> = [];
    const resolver: TrustedEnvResolver = {
      resolve: async (keys) => {
        assert.deepEqual(keys, ['PUBLIC_FLAG']);
        return { PUBLIC_FLAG: 'safe' };
      },
    };
    const fixture = nativeFixture({ head: command(0) }, undefined, resolver, async (request) => {
      seen.push(request.env);
      return command(0);
    });
    const item = nativeItem('head-only');
    item.action = { ...item.action, command: { ...(item.action as Extract<TestPlanItem['action'], { kind: 'native' }>).command, envKeys: ['PUBLIC_FLAG'] } } as TestPlanItem['action'];
    const result = await fixture.runner.run(item, fixture.context);
    assert.equal(result.status, 'passed');
    assert.deepEqual(seen, [{ PUBLIC_FLAG: 'safe' }]);
    assert(!JSON.stringify(result).includes('must-not-leak'));
  } finally {
    if (oldSecret === undefined) delete process.env.DIFFGUARD_UNREQUESTED_SECRET;
    else process.env.DIFFGUARD_UNREQUESTED_SECRET = oldSecret;
  }
});

test('native runner surfaces timeout, integrity and cleanup failures', async () => {
  const timedOut = nativeFixture({ head: { ...command(-1), timedOut: true } });
  assert.equal((await timedOut.runner.run(nativeItem('head-only'), timedOut.context)).category, 'environment');

  const dirty = nativeFixture({ head: command(0) });
  dirty.provider.audits.head = { clean: false, reason: 'Tracked source mutation was detected.' };
  const dirtyResult = await dirty.runner.run(nativeItem('head-only'), dirty.context);
  assert.equal(dirtyResult.status, 'failed');
  assert.equal(dirtyResult.category, 'test');

  const auditEnvironment = nativeFixture({ head: command(0) });
  auditEnvironment.provider.audits.head = { clean: false, failure: 'environment', reason: 'bounded audit failed' };
  const auditEnvironmentResult = await auditEnvironment.runner.run(nativeItem('head-only'), auditEnvironment.context);
  assert.equal(auditEnvironmentResult.status, 'not_run');
  assert.equal(auditEnvironmentResult.category, 'environment');

  const cleanup = nativeFixture({ head: command(0) });
  cleanup.provider.cleanupFails.add('head');
  const cleanupResult = await cleanup.runner.run(nativeItem('head-only'), cleanup.context);
  assert.equal(cleanupResult.status, 'failed');
  assert.equal(cleanupResult.category, 'environment');
  assert.match(cleanupResult.reason ?? '', /cleanup/i);
});

test('docker executor uses a pinned image and hardened container arguments', async () => {
  const root = await mkdtemp(join(tmpdir(), 'diffguard-docker-executor-'));
  await mkdir(join(root, 'checkout'));
  const calls: CommandSpec[] = [];
  const executor = new DockerSandboxedCommandExecutor({
    image: `registry.example/diffguard@sha256:${'a'.repeat(64)}`,
    run: async (spec) => {
      calls.push(spec);
      return command(0);
    },
    name: () => 'diffguard-test-container',
  });
  const sandbox = { ...sandboxFor('head'), rootDir: root, checkoutDir: join(root, 'checkout') };
  try {
    const result = await executor.execute({
      sandbox,
      command: { bin: 'npm', args: ['test'], cwd: '.', envKeys: [] },
      env: { PUBLIC_FLAG: '1' },
      timeoutMs: 1_000,
    });
    assert.equal(result.exitCode, 0);
    const run = calls[0] as CommandSpec;
    assert.equal(run.bin, 'docker');
    for (const pair of [['--network', 'none'], ['--read-only'], ['--cap-drop', 'ALL'], ['--security-opt', 'no-new-privileges']] as string[][]) {
      assert(pair.every((value) => run.args.includes(value)), `missing ${pair.join(' ')}`);
    }
    assert(run.args.includes(`registry.example/diffguard@sha256:${'a'.repeat(64)}`));
    assert(!run.args.some((value) => value.includes(process.env.HOME ?? 'impossible-home')));
    assert.equal(executor.capabilities.sourceWriteIsolation, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('docker executor rejects when timed-out run cannot remove the known container', async () => {
  const root = await mkdtemp(join(tmpdir(), 'diffguard-docker-cleanup-'));
  await mkdir(join(root, 'checkout'));
  const calls: CommandSpec[] = [];
  const executor = new DockerSandboxedCommandExecutor({
    image: `registry.example/diffguard@sha256:${'b'.repeat(64)}`,
    run: async (spec) => {
      calls.push(spec);
      if (spec.args[0] === 'run') return { ...command(-1), timedOut: true };
      return command(1, 'cleanup failed secret');
    },
    name: () => 'diffguard-known-container',
  });
  try {
    await assert.rejects(executor.execute({
      sandbox: { ...sandboxFor('head'), rootDir: root, checkoutDir: join(root, 'checkout') },
      command: { bin: 'npm', args: ['test'], cwd: '.', envKeys: [] }, env: {}, timeoutMs: 100,
    }), /cleanup/i);
    const cleanup = calls.find((call) => call.args[0] === 'rm');
    assert(cleanup?.args.includes('diffguard-known-container'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('docker executor propagates caller abort only after docker run settles and container cleanup completes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'diffguard-docker-abort-'));
  await mkdir(join(root, 'checkout'));
  const calls: CommandSpec[] = [];
  const events: string[] = [];
  const controller = new AbortController();
  let runStartedResolve: (() => void) | undefined;
  const runStarted = new Promise<void>((resolve) => { runStartedResolve = resolve; });
  const executor = new DockerSandboxedCommandExecutor({
    image: `registry.example/diffguard@sha256:${'c'.repeat(64)}`,
    run: async (spec) => {
      calls.push(spec);
      if (spec.args[0] === 'run') {
        events.push('run-start');
        runStartedResolve?.();
        return new Promise<CommandResult>((_resolve, reject) => {
          spec.signal?.addEventListener('abort', () => {
            events.push('run-abort');
            queueMicrotask(() => {
              events.push('run-settled');
              reject(new Error('docker run aborted'));
            });
          }, { once: true });
        });
      }
      events.push('cleanup');
      return command(0);
    },
    name: () => 'diffguard-abort-container',
  });
  const request = {
    sandbox: { ...sandboxFor('head'), rootDir: root, checkoutDir: join(root, 'checkout') },
    command: { bin: 'npm', args: ['test'], cwd: '.', envKeys: [] },
    env: {}, timeoutMs: 1_000, signal: controller.signal,
  };
  try {
    const execution = executor.execute(request);
    await runStarted;
    controller.abort(new Error('caller aborted'));
    await assert.rejects(execution, /aborted/i);
    assert.deepEqual(events, ['run-start', 'run-abort', 'run-settled', 'cleanup']);
    assert.equal(calls[0]?.signal, controller.signal);
    assert.equal(calls.at(-1)?.args[0], 'rm');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('native runner redacts dynamic trusted env values before returning direct process evidence', async () => {
  const secret = 'runtime-dynamic-secret-9f71';
  const resolver: TrustedEnvResolver = { resolve: async () => ({ RUNTIME_VALUE: secret }) };
  const fixture = nativeFixture({ head: command(0, secret, secret) }, undefined, resolver);
  const item = nativeItem('head-only');
  item.action = {
    ...(item.action as Extract<TestPlanItem['action'], { kind: 'native' }>),
    command: { ...(item.action as Extract<TestPlanItem['action'], { kind: 'native' }>).command, envKeys: ['RUNTIME_VALUE'] },
  } as TestPlanItem['action'];
  const result = await fixture.runner.run(item, fixture.context);
  assert.equal(result.status, 'passed');
  assert.doesNotMatch(JSON.stringify(result), new RegExp(secret));
  assert.match(JSON.stringify(result), /REDACTED/);
});

test('docker executor fails closed for bind mount source paths unsafe for Docker mount syntax', async () => {
  const root = await mkdtemp(join(tmpdir(), 'diffguard-docker-mount-'));
  await mkdir(join(root, 'checkout'));
  const calls: CommandSpec[] = [];
  const executor = new DockerSandboxedCommandExecutor({
    image: `registry.example/diffguard@sha256:${'d'.repeat(64)}`,
    run: async (spec) => { calls.push(spec); return command(0); },
  });
  try {
    await assert.rejects(executor.execute({
      sandbox: { ...sandboxFor('head'), rootDir: root, checkoutDir: `${join(root, 'checkout')},injected` },
      command: { bin: 'npm', args: ['test'], cwd: '.', envKeys: [] }, env: {}, timeoutMs: 1_000,
    }), /mount|path|unsafe/i);
    assert.equal(calls.length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function nativeFixture(
  results: Partial<Record<WorkspaceRevision, CommandResult>>,
  capabilityPatch: Partial<SandboxedCommandExecutor['capabilities']> = {},
  envResolver: TrustedEnvResolver = { resolve: async () => ({}) },
  execute?: SandboxedCommandExecutor['execute'],
) {
  const provider = new FakeSandboxProvider();
  const executor: SandboxedCommandExecutor = {
    capabilities: { sourceWriteIsolation: true, networkIsolation: true, secretIsolation: true, ...capabilityPatch },
    execute: execute ?? (async ({ sandbox }) => results[sandbox.revision === 'b'.repeat(40) ? 'base' : 'head'] ?? command(0)),
  };
  const runner = new NativeActionRunner({ sandboxProvider: provider, executor, envResolver });
  return { runner, provider, context: executionContext() };
}

class FakeSandboxProvider implements ExecutionSandboxProvider {
  created: WorkspaceRevision[] = [];
  cleaned: WorkspaceRevision[] = [];
  cleanupFails = new Set<WorkspaceRevision>();
  audits: Record<WorkspaceRevision, { clean: boolean; failure?: 'mutation' | 'environment'; reason?: string }> = {
    base: { clean: true }, head: { clean: true },
  };

  async create(_workspace: WorkspaceHandle, revision: WorkspaceRevision): Promise<ExecutionSandbox> {
    this.created.push(revision);
    const sandbox = sandboxFor(revision);
    return {
      ...sandbox,
      auditIntegrity: async () => this.audits[revision],
      cleanup: async () => {
        this.cleaned.push(revision);
        if (this.cleanupFails.has(revision)) throw new Error('cleanup secret detail');
      },
    };
  }
}

function sandboxFor(revision: WorkspaceRevision): ExecutionSandbox {
  return {
    rootDir: `/tmp/sandbox-${revision}`,
    checkoutDir: `/tmp/sandbox-${revision}/checkout`,
    revision: revision === 'base' ? 'b'.repeat(40) : 'h'.repeat(40),
    auditIntegrity: async () => ({ clean: true }), cleanup: async () => undefined,
  };
}

function command(exitCode: number, stderr = '', stdout = ''): CommandResult {
  return { exitCode, stdout, stderr, durationMs: 2 };
}

function executionContext(): ExecutionContext {
  const workspace = {
    rootDir: '/tmp/workspace', repoDir: '/tmp/workspace/repo', baseDir: '/tmp/workspace/base', headDir: '/tmp/workspace/head',
    baseRevision: 'b'.repeat(40), headRevision: 'h'.repeat(40), revisions: { base: 'b'.repeat(40), head: 'h'.repeat(40) },
    generatedDir: '/tmp/generated', source: { type: 'github-pr' as const, prNumber: 1, cloneUrl: 'https://example.test/repo.git' },
    resolveGenerated: () => '', preflightGenerated: async () => '', removeGenerated: async () => undefined,
    markExecutionStarted: () => undefined, writeGenerated: async () => '', cleanup: async () => undefined,
  };
  return { workspace, evidenceRoot: '/tmp/generated', allowedOrigins: [], networkPolicy: { allowPrivate: false } };
}

function nativeItem(comparison: 'head-only' | 'base-head'): TestPlanItem {
  return {
    id: 'NATIVE-001', title: 'native', comparison, risk: { level: 'high', reason: 'risk' }, source: 'diff',
    oracle: 'exit code', evidence: [], timeoutMs: 1_000,
    action: { kind: 'native', command: { bin: 'npm', args: ['test'], cwd: '.', envKeys: [] }, expectedExitCode: 0 },
  };
}
