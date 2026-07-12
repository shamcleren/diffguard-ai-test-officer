import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { CollectedContext } from '../collectors/contextCollector.js';
import { createCommandRunner, type CommandRunner, type CommandSpec } from './commandRunner.js';
import { WorkspaceManager } from './workspaceManager.js';

test('remote preparation clones once and creates detached base/head worktrees with generated roots', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'diffguard-workspace-unit-'));
  const workspaceRoot = join(tempRoot, 'prepared');
  const calls: CommandSpec[] = [];
  let removals = 0;
  const run: CommandRunner = async (spec) => {
    calls.push(spec);
    if (spec.args[0] === 'worktree' && spec.args[1] === 'add') await mkdir(spec.args[3] as string, { recursive: true });
    return { exitCode: 0, stdout: spec.args[0] === 'rev-parse' ? `${spec.cwd.endsWith('/base') ? 'base' : 'head'}-resolved\n` : '', stderr: '', durationMs: 1 };
  };
  const manager = new WorkspaceManager({
    run,
    makeTempDir: async () => {
      await mkdir(workspaceRoot, { recursive: true });
      return workspaceRoot;
    },
    removeDir: async (path) => {
      removals += 1;
      await rm(path, { recursive: true, force: true });
    },
  });

  const handle = await manager.prepare(remoteContext(), 'run-1');
  assert.equal(calls.filter((call) => call.bin === 'git' && call.args[0] === 'clone').length, 1);
  assert.deepEqual(calls.find((call) => call.args[0] === 'clone')?.args, ['clone', '--no-checkout', 'https://example.test/org/repo.git', 'repo']);
  assert(calls.some((call) => call.args[0] === 'worktree' && call.args.includes(handle.baseDir as string) && call.args.includes('base-sha')));
  assert(calls.some((call) => call.args[0] === 'fetch' && call.args.includes('refs/pull/42/head:refs/diffguard/head')));
  assert(calls.some((call) => call.args[0] === 'worktree' && call.args.includes(handle.headDir) && call.args.includes('head-sha')));
  assert.equal(handle.baseRevision, 'base-resolved');
  assert.equal(handle.headRevision, 'head-resolved');
  assert.equal(handle.generatedDir, join(handle.headDir, '.diffguard', 'generated', 'run-1'));
  assert.equal(handle.baseGeneratedDir, join(handle.baseDir as string, '.diffguard', 'generated', 'run-1'));
  assert.equal(handle.resolveGenerated('base.json', 'base'), join(handle.baseGeneratedDir as string, 'base.json'));

  await handle.cleanup();
  await handle.cleanup();
  assert.equal(removals, 1);
  await rm(tempRoot, { recursive: true, force: true });
});

test('prepares real base and head worktrees from one clone', async () => {
  const root = await mkdtemp(join(tmpdir(), 'diffguard-workspace-git-'));
  const source = join(root, 'source');
  const bare = join(root, 'remote.git');
  const prepared = join(root, 'prepared');
  await mkdir(source);
  const setupRun = createCommandRunner({ approvedRoots: [root] });
  await git(setupRun, source, ['init']);
  await git(setupRun, source, ['config', 'user.email', 'test@example.com']);
  await git(setupRun, source, ['config', 'user.name', 'DiffGuard Test']);
  await writeFile(join(source, 'version.txt'), 'base\n');
  await git(setupRun, source, ['add', 'version.txt']);
  await git(setupRun, source, ['commit', '-m', 'base']);
  const baseSha = (await git(setupRun, source, ['rev-parse', 'HEAD'])).stdout.trim();
  await writeFile(join(source, 'version.txt'), 'head\n');
  await git(setupRun, source, ['commit', '-am', 'head']);
  const headSha = (await git(setupRun, source, ['rev-parse', 'HEAD'])).stdout.trim();
  await git(setupRun, root, ['clone', '--bare', source, bare]);

  const calls: CommandSpec[] = [];
  const realRun = createCommandRunner({ approvedRoots: [root] });
  const manager = new WorkspaceManager({
    run: async (spec) => {
      calls.push(spec);
      return realRun(spec);
    },
    makeTempDir: async () => {
      await mkdir(prepared);
      return prepared;
    },
  });
  const context = remoteContext({ cloneUrl: bare, prNumber: undefined, baseSha, headSha });
  const handle = await manager.prepare(context, 'integration');

  assert.equal(await readFile(join(handle.baseDir as string, 'version.txt'), 'utf8'), 'base\n');
  assert.equal(await readFile(join(handle.headDir, 'version.txt'), 'utf8'), 'head\n');
  assert.equal(handle.baseRevision, baseSha);
  assert.equal(handle.headRevision, headSha);
  assert.equal(calls.filter((call) => call.args[0] === 'clone').length, 1);
  await writeFile(handle.resolveGenerated('head-evidence.json'), '{}');
  await writeFile(handle.resolveGenerated('base-evidence.json', 'base'), '{}');
  assert.match((await git(realRun, handle.headDir, ['status', '--porcelain'])).stdout, /^\?\? \.diffguard\//);
  assert.match((await git(realRun, handle.baseDir as string, ['status', '--porcelain'])).stdout, /^\?\? \.diffguard\//);
  assert.equal((await git(realRun, handle.headDir, ['diff', '--name-only'])).stdout, '');
  assert.equal((await git(realRun, handle.baseDir as string, ['diff', '--name-only'])).stdout, '');

  await handle.cleanup();
  await assert.rejects(access(prepared), /ENOENT/);
  await rm(root, { recursive: true, force: true });
});

test('local source does not clone and cleanup preserves tracked files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'diffguard-workspace-local-'));
  const tracked = join(root, 'tracked.txt');
  await writeFile(tracked, 'keep me');
  const calls: CommandSpec[] = [];
  const manager = new WorkspaceManager({
    cwd: '/unused',
    run: async (spec) => {
      calls.push(spec);
      return { exitCode: 0, stdout: '', stderr: '', durationMs: 0 };
    },
  });
  const handle = await manager.prepare(localContext(root), 'local-run');
  await writeFile(handle.resolveGenerated('evidence.json'), '{}');

  assert.equal(handle.headDir, await realpath(root));
  assert.equal(calls.length, 0);
  await handle.cleanup();
  assert.equal(await readFile(tracked, 'utf8'), 'keep me');
  await assert.rejects(access(handle.generatedDir), /ENOENT/);
  await rm(root, { recursive: true, force: true });
});

test('declared revision failures are reported with their preparation stage', async () => {
  for (const failingRevision of ['base-sha', 'head-sha'] as const) {
    const root = await mkdtemp(join(tmpdir(), 'diffguard-workspace-failure-'));
    const manager = new WorkspaceManager({
      makeTempDir: async () => root,
      run: async (spec) => {
        if (spec.args[0] === 'worktree' && spec.args[1] === 'add') await mkdir(spec.args[3] as string, { recursive: true });
        return {
          exitCode: spec.args.includes(failingRevision) ? 128 : 0,
          stdout: '',
          stderr: spec.args.includes(failingRevision) ? 'unknown revision' : '',
          durationMs: 1,
        };
      },
    });
    await assert.rejects(manager.prepare(remoteContext(), 'failure'), new RegExp(`environment.*${failingRevision.startsWith('base') ? 'base' : 'head'}`, 'i'));
    await rm(root, { recursive: true, force: true });
  }
});

test('a remote source without a base revision still provides a head workspace', async () => {
  const root = await mkdtemp(join(tmpdir(), 'diffguard-workspace-no-base-'));
  const manager = new WorkspaceManager({
    makeTempDir: async () => root,
    run: async (spec) => {
      if (spec.args[0] === 'worktree' && spec.args[1] === 'add') await mkdir(spec.args[3] as string, { recursive: true });
      return { exitCode: 0, stdout: spec.args[0] === 'rev-parse' ? 'head-resolved\n' : '', stderr: '', durationMs: 1 };
    },
  });
  const handle = await manager.prepare(remoteContext({ baseSha: undefined, baseRef: undefined }), 'no-base');

  assert.equal(handle.baseDir, undefined);
  assert.equal(handle.baseRevision, undefined);
  assert.equal(handle.headRevision, 'head-resolved');
  await handle.cleanup();
});

test('cleanup surfaces removal failures and stays idempotent', async () => {
  const root = await mkdtemp(join(tmpdir(), 'diffguard-workspace-cleanup-'));
  let removalAttempts = 0;
  const manager = new WorkspaceManager({
    makeTempDir: async () => root,
    removeDir: async () => {
      removalAttempts += 1;
      throw new Error('remove denied');
    },
    run: async (spec) => {
      if (spec.args[0] === 'worktree' && spec.args[1] === 'add') await mkdir(spec.args[3] as string, { recursive: true });
      return { exitCode: 0, stdout: '', stderr: '', durationMs: 1 };
    },
  });
  const handle = await manager.prepare(remoteContext(), 'cleanup');

  await assert.rejects(handle.cleanup(), /cleanup failed/i);
  await assert.rejects(handle.cleanup(), /cleanup failed/i);
  assert.equal(removalAttempts, 1);
  await rm(root, { recursive: true, force: true });
});

test('generated path jail rejects absolute, empty, parent, and symlink escapes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'diffguard-workspace-jail-'));
  const outside = await mkdtemp(join(tmpdir(), 'diffguard-workspace-outside-'));
  const handle = await new WorkspaceManager().prepare(localContext(root), 'jail');
  try {
    assert.throws(() => handle.resolveGenerated(''), /empty/i);
    assert.throws(() => handle.resolveGenerated('/tmp/escape'), /absolute/i);
    assert.throws(() => handle.resolveGenerated('../escape'), /parent|escape/i);
    await symlink(outside, join(handle.generatedDir, 'link'));
    assert.throws(() => handle.resolveGenerated('link/evidence.json'), /escape/i);
    assert.throws(() => handle.resolveGenerated('evidence.json', 'base'), /base.*unavailable/i);
  } finally {
    await handle.cleanup();
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('local preparation rejects a generated root redirected outside the repository', async () => {
  const root = await mkdtemp(join(tmpdir(), 'diffguard-workspace-root-jail-'));
  const outside = await mkdtemp(join(tmpdir(), 'diffguard-workspace-root-outside-'));
  try {
    await symlink(outside, join(root, '.diffguard'));
    await assert.rejects(new WorkspaceManager().prepare(localContext(root), 'jail'), /escape.*symlink|outside.*repository/i);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

async function git(run: CommandRunner, cwd: string, args: string[]) {
  const result = await run({ bin: 'git', args, cwd, timeoutMs: 5_000 });
  assert.equal(result.exitCode, 0, result.stderr);
  return result;
}

function remoteContext(overrides: Partial<NonNullable<CollectedContext['source']>> = {}): CollectedContext {
  return {
    diffText: '',
    changedPaths: [],
    rawInput: { prUrl: 'https://github.com/org/repo/pull/42', contractPath: 'ai-test.yaml', mode: 'execute', browserMock: 'deny', outDir: 'reports' },
    source: {
      type: 'github-pr',
      cloneUrl: 'https://example.test/org/repo.git',
      prNumber: 42,
      baseSha: 'base-sha',
      headSha: 'head-sha',
      ...overrides,
    },
  };
}

function localContext(repoRoot: string): CollectedContext {
  return {
    diffText: '',
    changedPaths: [],
    rawInput: { diffPath: 'change.diff', repoRoot, contractPath: 'ai-test.yaml', mode: 'execute', browserMock: 'deny', outDir: 'reports' },
    source: { type: 'file', repoRoot },
  };
}
