import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { CollectedContext } from '../collectors/contextCollector.js';
import { createCommandRunner, type CommandRunner, type CommandSpec } from './commandRunner.js';
import { WorkspaceManager, type WorkspaceHandle, type WorkspaceManagerOptions } from './workspaceManager.js';

type WritableWorkspaceHandle = WorkspaceHandle & {
  writeGenerated(relativePath: string, data: string | Uint8Array): Promise<string>;
};

test('remote preparation clones once and creates detached base/head worktrees with generated roots', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'diffguard-workspace-unit-'));
  const workspaceRoot = join(tempRoot, 'prepared');
  const calls: CommandSpec[] = [];
  let removals = 0;
  const run: CommandRunner = async (spec) => {
    calls.push(spec);
    if (spec.args[0] === 'worktree' && spec.args[1] === 'add') await mkdir(worktreePath(spec), { recursive: true });
    return { exitCode: 0, stdout: spec.args[0] === 'rev-parse' ? `${spec.cwd.endsWith('/base') ? 'base' : 'head'}-sha\n` : '', stderr: '', durationMs: 1 };
  };
  const manager = new WorkspaceManager(trustedMetadata({
    run,
    makeTempDir: async () => {
      await mkdir(workspaceRoot, { recursive: true });
      return workspaceRoot;
    },
    removeDir: async (path) => {
      removals += 1;
      await rm(path, { recursive: true, force: true });
    },
  }));

  const handle = await manager.prepare(remoteContext(), 'run-1');
  assert.equal(calls.filter((call) => call.bin === 'git' && call.args[0] === 'clone').length, 1);
  assert.deepEqual(calls.find((call) => call.args[0] === 'clone')?.args, ['clone', '--no-checkout', '--', 'https://example.test/org/repo.git', 'repo']);
  assert(calls.some((call) => call.args[0] === 'worktree' && call.args.includes(handle.baseDir as string) && call.args.includes('base-sha')));
  assert(calls.some((call) => call.args[0] === 'fetch' && call.args.includes('refs/pull/42/head:refs/diffguard/head')));
  assert(calls.some((call) => call.args[0] === 'worktree' && call.args.includes(handle.headDir) && call.args.includes('head-sha')));
  assert.equal(handle.baseRevision, 'base-sha');
  assert.equal(handle.headRevision, 'head-sha');
  assert(handle.generatedDir.startsWith(join(handle.headDir, '.diffguard', 'generated', 'run-1-')));
  assert(handle.baseGeneratedDir?.startsWith(join(handle.baseDir as string, '.diffguard', 'generated', 'run-1-')));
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
    trustedTestPolicy: { allowLocalCloneUrls: true, allowMissingSourceUrl: true },
  });
  const context: CollectedContext = {
    ...remoteContext(),
    source: { type: 'gitlab-mr', mrNumber: 1, cloneUrl: bare, baseSha, headSha },
  };
  const handle = await manager.prepare(context, 'integration');

  assert.equal(await readFile(join(handle.baseDir as string, 'version.txt'), 'utf8'), 'base\n');
  assert.equal(await readFile(join(handle.headDir, 'version.txt'), 'utf8'), 'head\n');
  assert.equal(handle.baseRevision, baseSha);
  assert.equal(handle.headRevision, headSha);
  assert.equal(calls.filter((call) => call.args[0] === 'clone').length, 1);
  await handle.writeGenerated('head-evidence.json', '{}');
  await handle.writeGenerated('base-evidence.json', '{}', 'base');
  assert.match((await git(realRun, handle.headDir, ['status', '--porcelain'])).stdout, /^\?\? \.diffguard\//);
  assert.match((await git(realRun, handle.baseDir as string, ['status', '--porcelain'])).stdout, /^\?\? \.diffguard\//);
  assert.equal((await git(realRun, handle.headDir, ['diff', '--name-only'])).stdout, '');
  assert.equal((await git(realRun, handle.baseDir as string, ['diff', '--name-only'])).stdout, '');

  await handle.cleanup();
  await assert.rejects(access(prepared), /ENOENT/);
  await rm(root, { recursive: true, force: true });
});

test('prepares GitHub and GitLab fork heads from a separate validated remote', async () => {
  const root = await mkdtemp(join(tmpdir(), 'diffguard-workspace-forks-'));
  const fixture = await createForkFixture(root);
  const realRun = createCommandRunner({ approvedRoots: [root] });
  try {
    for (const provider of ['github-pr', 'gitlab-mr'] as const) {
      const prepared = join(root, `prepared-${provider}`);
      const calls: CommandSpec[] = [];
      const options = {
        run: async (spec: CommandSpec) => {
          calls.push(spec);
          return realRun(spec);
        },
        makeTempDir: async () => {
          await mkdir(prepared);
          return prepared;
        },
        trustedTestPolicy: { allowLocalCloneUrls: true, allowMissingSourceUrl: true },
      } as ConstructorParameters<typeof WorkspaceManager>[0] & { trustedTestPolicy: { allowLocalCloneUrls: boolean; allowMissingSourceUrl: boolean } };
      const source = {
        type: provider,
        cloneUrl: fixture.targetBare,
        headCloneUrl: fixture.forkBare,
        baseRef: 'main',
        baseSha: fixture.baseSha,
        headRef: 'feature',
        headSha: fixture.headSha,
        ...(provider === 'github-pr' ? { prNumber: 7 } : { mrNumber: 7 }),
      } as NonNullable<CollectedContext['source']> & { headCloneUrl: string };
      const handle = await new WorkspaceManager(options).prepare({ ...remoteContext(), source }, `fork-${provider}`);

      assert.equal(await readFile(join(handle.baseDir as string, 'version.txt'), 'utf8'), 'base\n');
      assert.equal(await readFile(join(handle.headDir, 'version.txt'), 'utf8'), 'fork-head\n');
      assert.equal(calls.filter((call) => call.args[0] === 'clone').length, 1);
      assert(calls.some((call) => call.args[0] === 'remote' && call.args[1] === 'add'));
      await handle.cleanup();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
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
  await handle.writeGenerated('evidence.json', '{}');

  assert.equal(handle.headDir, await realpath(root));
  assert.equal(calls.length, 0);
  await handle.cleanup();
  assert.equal(await readFile(tracked, 'utf8'), 'keep me');
  await assert.rejects(access(handle.generatedDir), /ENOENT/);
  await rm(root, { recursive: true, force: true });
});

test('local preparation never reuses a pre-existing run-id directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'diffguard-workspace-exclusive-'));
  const preExisting = join(root, '.diffguard', 'generated', 'shared-run');
  await mkdir(preExisting, { recursive: true });
  await writeFile(join(preExisting, 'foreign.txt'), 'foreign');
  const handle = await new WorkspaceManager().prepare(localContext(root), 'shared-run');
  try {
    assert.notEqual(handle.generatedDir, preExisting);
    await handle.cleanup();
    assert.equal(await readFile(join(preExisting, 'foreign.txt'), 'utf8'), 'foreign');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('concurrent local preparations have distinct ownership and cross-cleanup safety', async () => {
  const root = await mkdtemp(join(tmpdir(), 'diffguard-workspace-concurrent-'));
  const manager = new WorkspaceManager();
  const [first, second] = await Promise.all([
    manager.prepare(localContext(root), 'same-run'),
    manager.prepare(localContext(root), 'same-run'),
  ]);
  try {
    assert.notEqual(first.generatedDir, second.generatedDir);
    await first.cleanup();
    await access(second.generatedDir);
    await second.cleanup();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('generated writes create safe parents and reject existing or symlink targets', async () => {
  const root = await mkdtemp(join(tmpdir(), 'diffguard-workspace-write-'));
  const outside = await mkdtemp(join(tmpdir(), 'diffguard-workspace-write-outside-'));
  const outsideFile = join(outside, 'outside.txt');
  await writeFile(outsideFile, 'outside');
  const handle = await new WorkspaceManager().prepare(localContext(root), 'writes') as WritableWorkspaceHandle;
  try {
    assert.equal(typeof handle.writeGenerated, 'function');
    const nested = await handle.writeGenerated('nested/evidence.json', '{}');
    assert.equal(await readFile(nested, 'utf8'), '{}');
    await assert.rejects(handle.writeGenerated('nested/evidence.json', 'replace'), /exist|exclusive/i);

    await symlink(outside, join(handle.generatedDir, 'parent-link'));
    await assert.rejects(handle.writeGenerated('parent-link/escape.txt', 'escape'), /symlink|escape/i);
    await symlink(outsideFile, join(handle.generatedDir, 'file-link'));
    await assert.rejects(handle.writeGenerated('file-link', 'escape'), /symlink|exist|exclusive/i);
    assert.equal(await readFile(outsideFile, 'utf8'), 'outside');
  } finally {
    await handle.cleanup().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('failed generated write removes its temporary file and can be retried', async () => {
  const root = await mkdtemp(join(tmpdir(), 'diffguard-workspace-write-retry-'));
  const handle = await new WorkspaceManager().prepare(localContext(root), 'write-retry');
  try {
    await assert.rejects(
      handle.writeGenerated('retry.bin', { invalid: true } as unknown as Uint8Array),
      /data|buffer|string|argument|type/i,
    );
    const entriesAfterFailure = await readdir(handle.generatedDir);
    assert.equal(entriesAfterFailure.includes('retry.bin'), false);
    assert.equal(entriesAfterFailure.some((entry) => entry.includes('.tmp-')), false);

    await handle.writeGenerated('retry.bin', 'retry-ok');
    assert.equal(await readFile(join(handle.generatedDir, 'retry.bin'), 'utf8'), 'retry-ok');
  } finally {
    await handle.cleanup();
    await rm(root, { recursive: true, force: true });
  }
});

test('generated removal is idempotent and only removes files written by its handle', async () => {
  const root = await mkdtemp(join(tmpdir(), 'diffguard-workspace-remove-'));
  const handle = await new WorkspaceManager().prepare(localContext(root), 'remove');
  const preExisting = join(handle.generatedDir, 'pre-existing.txt');
  await writeFile(preExisting, 'preserve');
  try {
    await handle.writeGenerated('owned.txt', 'owned');
    await handle.removeGenerated('pre-existing.txt');
    assert.equal(await readFile(preExisting, 'utf8'), 'preserve');
    await handle.removeGenerated('owned.txt');
    await handle.removeGenerated('owned.txt');
    await assert.rejects(access(join(handle.generatedDir, 'owned.txt')), /ENOENT/);
  } finally {
    await handle.cleanup();
    await rm(root, { recursive: true, force: true });
  }
});

test('generated removal quarantines before identity check and never deletes a swapped file', async () => {
  const root = await mkdtemp(join(tmpdir(), 'diffguard-workspace-remove-swap-'));
  let quarantine = '';
  let stolen = '';
  const manager = new WorkspaceManager({
    afterGeneratedQuarantineInspect: async (quarantinePath, targetPath) => {
      quarantine = quarantinePath;
      stolen = `${quarantinePath}.stolen`;
      await rename(quarantinePath, stolen);
      await writeFile(quarantinePath, 'foreign-quarantine');
      await writeFile(targetPath, 'foreign-target');
    },
  });
  const handle = await manager.prepare(localContext(root), 'remove-swap');
  try {
    await handle.writeGenerated('owned.txt', 'owned');
    await assert.rejects(handle.removeGenerated('owned.txt'), /rollback|identity|restore/i);
    assert.equal(await readFile(join(handle.generatedDir, 'owned.txt'), 'utf8'), 'foreign-target');
    assert.equal(await readFile(stolen, 'utf8'), 'owned');
    const preserved = (await readdir(handle.generatedDir)).filter((entry) => entry.startsWith('.diffguard-rollback-'));
    const contents = await Promise.all(preserved.map((entry) => readFile(join(handle.generatedDir, entry), 'utf8')));
    assert.ok(contents.includes('foreign-quarantine'));
  } finally {
    await handle.cleanup();
    await rm(root, { recursive: true, force: true });
  }
});

test('execution seal permanently rejects generated workspace mutation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'diffguard-workspace-seal-'));
  const handle = await new WorkspaceManager().prepare(localContext(root), 'seal');
  try {
    await handle.writeGenerated('before.txt', 'owned');
    handle.markExecutionStarted();
    handle.markExecutionStarted();
    await assert.rejects(handle.preflightGenerated('after.txt'), /execution.*started|sealed/i);
    await assert.rejects(handle.writeGenerated('after.txt', 'blocked'), /execution.*started|sealed/i);
    await assert.rejects(handle.removeGenerated('before.txt'), /execution.*started|sealed/i);
  } finally {
    await handle.cleanup();
    await rm(root, { recursive: true, force: true });
  }
});

test('cleanup refuses a tampered ownership marker and preserves the directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'diffguard-workspace-owner-'));
  const handle = await new WorkspaceManager().prepare(localContext(root), 'owner');
  const marker = join(handle.generatedDir, '.diffguard-owner');
  try {
    await access(marker);
    await writeFile(marker, 'foreign-owner');
    await assert.rejects(handle.cleanup(), /owner|marker|identity/i);
    await access(handle.generatedDir);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('cleanup refuses a generated-directory symlink swap without deleting its target', async () => {
  const root = await mkdtemp(join(tmpdir(), 'diffguard-workspace-cleanup-swap-'));
  const outside = await mkdtemp(join(tmpdir(), 'diffguard-workspace-cleanup-target-'));
  const sentinel = join(outside, 'sentinel.txt');
  await writeFile(sentinel, 'keep');
  const handle = await new WorkspaceManager().prepare(localContext(root), 'swap');
  try {
    await rm(handle.generatedDir, { recursive: true, force: true });
    await symlink(outside, handle.generatedDir);
    await assert.rejects(handle.cleanup(), /symlink|owner|identity|realpath/i);
    assert.equal(await readFile(sentinel, 'utf8'), 'keep');
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('declared revision failures are reported with their preparation stage', async () => {
  for (const failingRevision of ['base-sha', 'head-sha'] as const) {
    const root = await mkdtemp(join(tmpdir(), 'diffguard-workspace-failure-'));
    const manager = new WorkspaceManager(trustedMetadata({
      makeTempDir: async () => root,
      run: async (spec) => {
        if (spec.args[0] === 'worktree' && spec.args[1] === 'add') await mkdir(worktreePath(spec), { recursive: true });
        return {
          exitCode: spec.args.includes(failingRevision) ? 128 : 0,
          stdout: '',
          stderr: spec.args.includes(failingRevision) ? 'unknown revision' : '',
          durationMs: 1,
        };
      },
    }));
    await assert.rejects(manager.prepare(remoteContext(), 'failure'), new RegExp(`environment.*${failingRevision.startsWith('base') ? 'base' : 'head'}`, 'i'));
    await rm(root, { recursive: true, force: true });
  }
});

test('GitLab fork merge request fetches advertised refs and checks out exact SHAs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'diffguard-workspace-gitlab-'));
  const calls: CommandSpec[] = [];
  const manager = new WorkspaceManager(trustedMetadata({
    makeTempDir: async () => root,
    run: async (spec) => {
      calls.push(spec);
      if (spec.args[0] === 'worktree' && spec.args[1] === 'add') await mkdir(worktreePath(spec), { recursive: true });
      const revision = spec.cwd.endsWith('/base') ? 'base-sha' : 'head-sha';
      return { exitCode: 0, stdout: spec.args[0] === 'rev-parse' ? `${revision}\n` : '', stderr: '', durationMs: 1 };
    },
  }));
  const handle = await manager.prepare(gitLabContext(), 'gitlab');
  const fetches = calls.filter((call) => call.args[0] === 'fetch').map((call) => call.args);

  assert.deepEqual(fetches, [
    ['fetch', '--', 'origin', 'main'],
    ['fetch', '--', 'origin', 'refs/merge-requests/505/head:refs/diffguard/head'],
  ]);
  assert(calls.some((call) => call.args[0] === 'worktree' && call.args.includes(handle.baseDir as string) && call.args.includes('base-sha')));
  assert(calls.some((call) => call.args[0] === 'worktree' && call.args.includes(handle.headDir) && call.args.includes('head-sha')));
  await handle.cleanup();
});

test('GitLab merge request ref failure falls back to the advertised head branch', async () => {
  const root = await mkdtemp(join(tmpdir(), 'diffguard-workspace-gitlab-fallback-'));
  const calls: CommandSpec[] = [];
  const manager = new WorkspaceManager(trustedMetadata({
    makeTempDir: async () => root,
    run: async (spec) => {
      calls.push(spec);
      if (spec.args[0] === 'worktree' && spec.args[1] === 'add') await mkdir(worktreePath(spec), { recursive: true });
      const mergeRequestFetch = spec.args.includes('refs/merge-requests/505/head:refs/diffguard/head');
      return {
        exitCode: mergeRequestFetch ? 128 : 0,
        stdout: spec.args[0] === 'rev-parse' ? 'head-sha\n' : '',
        stderr: mergeRequestFetch ? 'MR ref unavailable' : '',
        durationMs: 1,
      };
    },
  }));
  const context = gitLabContext({ baseRef: undefined, baseSha: undefined });
  const handle = await manager.prepare(context, 'fallback');
  const fetches = calls.filter((call) => call.args[0] === 'fetch').map((call) => call.args);

  assert.deepEqual(fetches, [
    ['fetch', '--', 'origin', 'refs/merge-requests/505/head:refs/diffguard/head'],
    ['fetch', '--', 'origin', 'fork/story'],
  ]);
  assert(calls.some((call) => call.args[0] === 'worktree' && call.args.includes('head-sha')));
  await handle.cleanup();
});

test('GitLab merge request falls back to head SHA only after MR and branch refs fail', async () => {
  const root = await mkdtemp(join(tmpdir(), 'diffguard-workspace-gitlab-sha-'));
  const calls: CommandSpec[] = [];
  const manager = new WorkspaceManager(trustedMetadata({
    makeTempDir: async () => root,
    run: async (spec) => {
      calls.push(spec);
      if (spec.args[0] === 'worktree' && spec.args[1] === 'add') await mkdir(worktreePath(spec), { recursive: true });
      const failingFetch = spec.args[0] === 'fetch' && !spec.args.includes('head-sha');
      return {
        exitCode: failingFetch ? 128 : 0,
        stdout: spec.args[0] === 'rev-parse' ? 'head-sha\n' : '',
        stderr: failingFetch ? 'ref unavailable' : '',
        durationMs: 1,
      };
    },
  }));
  const handle = await manager.prepare(gitLabContext({ baseRef: undefined, baseSha: undefined }), 'sha-fallback');
  const fetchTargets = calls.filter((call) => call.args[0] === 'fetch').map((call) => call.args.at(-1));

  assert.deepEqual(fetchTargets, [
    'refs/merge-requests/505/head:refs/diffguard/head',
    'fork/story',
    'head-sha',
  ]);
  await handle.cleanup();
});

test('rejects base or head checkout when rev-parse does not match the declared SHA', async () => {
  for (const mismatchedStage of ['base', 'head'] as const) {
    const root = await mkdtemp(join(tmpdir(), 'diffguard-workspace-sha-check-'));
    const manager = new WorkspaceManager(trustedMetadata({
      makeTempDir: async () => root,
      run: async (spec) => {
        if (spec.args[0] === 'worktree' && spec.args[1] === 'add') await mkdir(worktreePath(spec), { recursive: true });
        const stage = spec.cwd.endsWith('/base') ? 'base' : 'head';
        const revision = stage === mismatchedStage ? 'wrong-sha' : `${stage}-sha`;
        return { exitCode: 0, stdout: spec.args[0] === 'rev-parse' ? `${revision}\n` : '', stderr: '', durationMs: 1 };
      },
    }));

    await assert.rejects(manager.prepare(gitLabContext(), `mismatch-${mismatchedStage}`), new RegExp(`environment.*${mismatchedStage}.*match`, 'i'));
    await rm(root, { recursive: true, force: true });
  }
});

test('redacts secret-bearing fetch failures from workspace errors', async () => {
  const root = await mkdtemp(join(tmpdir(), 'diffguard-workspace-redaction-'));
  const secret = 'oauth-super-secret';
  const manager = new WorkspaceManager(trustedMetadata({
    makeTempDir: async () => root,
    run: async (spec) => ({
      exitCode: spec.args[0] === 'fetch' ? 128 : 0,
      stdout: '',
      stderr: spec.args[0] === 'fetch' ? `Authorization: Bearer ${secret}` : '',
      durationMs: 1,
    }),
  }));
  const failure = await manager.prepare(gitLabContext({ baseRef: undefined, baseSha: undefined }), 'redaction')
    .then(() => undefined, (error: unknown) => error);

  assert(failure instanceof Error);
  assert.match(failure.message, /environment.*head/i);
  assert.doesNotMatch(failure.message, new RegExp(secret));
  await rm(root, { recursive: true, force: true });
});

test('a remote source without a base revision still provides a head workspace', async () => {
  const root = await mkdtemp(join(tmpdir(), 'diffguard-workspace-no-base-'));
  const manager = new WorkspaceManager(trustedMetadata({
    makeTempDir: async () => root,
    run: async (spec) => {
      if (spec.args[0] === 'worktree' && spec.args[1] === 'add') await mkdir(worktreePath(spec), { recursive: true });
      return { exitCode: 0, stdout: spec.args[0] === 'rev-parse' ? 'head-sha\n' : '', stderr: '', durationMs: 1 };
    },
  }));
  const handle = await manager.prepare(remoteContext({ baseSha: undefined, baseRef: undefined }), 'no-base');

  assert.equal(handle.baseDir, undefined);
  assert.equal(handle.baseRevision, undefined);
  assert.equal(handle.headRevision, 'head-sha');
  await handle.cleanup();
});

test('cleanup surfaces removal failures and stays idempotent', async () => {
  const root = await mkdtemp(join(tmpdir(), 'diffguard-workspace-cleanup-'));
  const secret = 'cleanup-oauth-secret';
  let removalAttempts = 0;
  const manager = new WorkspaceManager(trustedMetadata({
    makeTempDir: async () => root,
    removeDir: async () => {
      removalAttempts += 1;
      throw new Error(`remove denied: ${secret}`);
    },
    run: async (spec) => {
      if (spec.args[0] === 'worktree' && spec.args[1] === 'add') await mkdir(worktreePath(spec), { recursive: true });
      const cleanupFailure = spec.args[0] === 'worktree' && spec.args[1] === 'remove';
      return { exitCode: cleanupFailure ? 128 : 0, stdout: '', stderr: cleanupFailure ? secret : '', durationMs: 1 };
    },
  }));
  const handle = await manager.prepare(remoteContext(), 'cleanup');

  const failure = await handle.cleanup().then(() => undefined, (error: unknown) => error);
  assert(failure instanceof AggregateError);
  assert.doesNotMatch(failure.errors.map(String).join('\n'), new RegExp(secret));
  await assert.rejects(handle.cleanup(), /cleanup failed/i);
  assert.equal(removalAttempts, 1);
  await rm(root, { recursive: true, force: true });
});

test('local cleanup has a finite deadline when directory removal hangs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'diffguard-workspace-cleanup-timeout-'));
  const managerOptions = {
    commandTimeoutMs: 30,
    removeDir: async (path: string, signal: AbortSignal) => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      if (!signal.aborted) await rm(path, { recursive: true, force: true });
    },
  } as WorkspaceManagerOptions;
  const manager = new WorkspaceManager(managerOptions);
  const handle = await manager.prepare(localContext(root), 'cleanup-timeout');
  const outcome = await Promise.race([
    handle.cleanup().then(() => 'resolved', (error: unknown) => error),
    new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 200)),
  ]);

  assert(outcome instanceof Error);
  assert.match(outcome.message, /cleanup.*timed out|deadline/i);
  await new Promise((resolve) => setTimeout(resolve, 120));
  await access(handle.generatedDir);
  await rm(root, { recursive: true, force: true });
});

test('remote cleanup total deadline prevents later root removal', async () => {
  const root = await mkdtemp(join(tmpdir(), 'diffguard-workspace-total-cleanup-'));
  let rootRemovalCalls = 0;
  const manager = new WorkspaceManager(trustedMetadata({
    commandTimeoutMs: 40,
    makeTempDir: async () => root,
    removeDir: async () => {
      rootRemovalCalls += 1;
    },
    run: async (spec) => {
      if (spec.args[0] === 'worktree' && spec.args[1] === 'add') await mkdir(worktreePath(spec), { recursive: true });
      if (spec.args[0] === 'worktree' && spec.args[1] === 'remove') await new Promise((resolve) => setTimeout(resolve, 30));
      return { exitCode: 0, stdout: spec.args[0] === 'rev-parse' ? `${spec.cwd.endsWith('/base') ? 'base' : 'head'}-sha\n` : '', stderr: '', durationMs: 1 };
    },
  }));
  const handle = await manager.prepare(remoteContext(), 'total-cleanup');
  const outcome = await handle.cleanup().then(() => 'resolved', (error: unknown) => error);

  assert(outcome instanceof Error);
  assert.match(outcome.message, /cleanup.*timed out|deadline/i);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(rootRemovalCalls, 0);
  await rm(root, { recursive: true, force: true });
});

test('every workspace git command receives the configured finite timeout and option separator', async () => {
  const root = await mkdtemp(join(tmpdir(), 'diffguard-workspace-timeout-'));
  const calls: CommandSpec[] = [];
  const options = {
    commandTimeoutMs: 777,
    trustedTestPolicy: { allowSyntheticMetadata: true, allowMissingSourceUrl: true },
    makeTempDir: async () => root,
    run: async (spec: CommandSpec) => {
      calls.push(spec);
      if (spec.args[0] === 'worktree' && spec.args[1] === 'add') await mkdir(worktreePath(spec), { recursive: true });
      return { exitCode: 0, stdout: spec.args[0] === 'rev-parse' ? `${spec.cwd.endsWith('/base') ? 'base' : 'head'}-sha\n` : '', stderr: '', durationMs: 1 };
    },
  } as ConstructorParameters<typeof WorkspaceManager>[0] & { commandTimeoutMs: number };
  const handle = await new WorkspaceManager(options).prepare(remoteContext(), 'timeouts');
  await handle.cleanup();

  assert(calls.length > 0);
  const cleanupCalls = calls.filter((call) => call.args[0] === 'worktree' && call.args[1] === 'remove');
  const preparationCalls = calls.filter((call) => !cleanupCalls.includes(call));
  assert(preparationCalls.every((call) => call.timeoutMs === 777));
  assert(cleanupCalls.every((call) => Number.isSafeInteger(call.timeoutMs) && (call.timeoutMs as number) > 0 && (call.timeoutMs as number) <= 777));
  for (const call of calls) {
    if (call.args[0] === 'clone' || call.args[0] === 'fetch') assert(call.args.includes('--'));
    if (call.args[0] === 'worktree') assert(call.args.includes('--'));
    if (call.args[0] === 'rev-parse') assert(call.args.includes('--end-of-options'));
  }
});

test('rejects dangerous remote metadata before running git', async () => {
  const cases: Array<{ name: string; source: NonNullable<CollectedContext['source']>; pattern: RegExp }> = [
    { name: 'pull number', source: validRemoteSource({ prNumber: 0 }), pattern: /pull request number/i },
    { name: 'merge number', source: validGitLabSource({ mrNumber: -1 }), pattern: /merge request number/i },
    { name: 'sha', source: validRemoteSource({ baseSha: 'not-a-full-sha' }), pattern: /sha/i },
    { name: 'option ref', source: validRemoteSource({ baseRef: '-upload-pack=evil' }), pattern: /ref/i },
    { name: 'refspec', source: validRemoteSource({ headRef: 'main:refs/heads/pwn' }), pattern: /ref/i },
    { name: 'control ref', source: validRemoteSource({ headRef: 'main\nunsafe' }), pattern: /ref/i },
    { name: 'file URL', source: validRemoteSource({ cloneUrl: 'file:///tmp/repo.git' }), pattern: /clone url|protocol/i },
    { name: 'local URL', source: validRemoteSource({ cloneUrl: '/tmp/repo.git' }), pattern: /clone url|protocol/i },
    { name: 'userinfo URL', source: validRemoteSource({ cloneUrl: 'https://token@example.test/org/repo.git' }), pattern: /userinfo|credentials/i },
    { name: 'helper URL', source: validRemoteSource({ cloneUrl: 'ext::sh -c exploit' }), pattern: /clone url|protocol/i },
    { name: 'host mismatch', source: validRemoteSource({ url: 'https://github.example.test/org/repo/pull/42', cloneUrl: 'https://evil.example.test/org/repo.git' }), pattern: /host/i },
    { name: 'missing source URL', source: validRemoteSource({ url: undefined }), pattern: /source url/i },
    { name: 'search URL', source: validRemoteSource({ cloneUrl: 'https://example.test/org/repo.git?token=secret' }), pattern: /search|query/i },
    { name: 'hash URL', source: validRemoteSource({ cloneUrl: 'https://example.test/org/repo.git#fragment' }), pattern: /hash|fragment/i },
    { name: 'SSH username', source: validRemoteSource({ cloneUrl: 'ssh://deploy@example.test/org/repo.git' }), pattern: /username/i },
    { name: 'SSH password', source: validRemoteSource({ cloneUrl: 'ssh://git:secret@example.test/org/repo.git' }), pattern: /password|credentials/i },
    { name: 'HTTPS port', source: validRemoteSource({ url: 'https://example.test:8443/org/repo/pull/42', cloneUrl: 'https://example.test/org/repo.git' }), pattern: /port|authority/i },
    { name: 'SSH port', source: validRemoteSource({ cloneUrl: 'ssh://git@example.test:2222/org/repo.git' }), pattern: /port|authority/i },
  ];

  for (const invalid of cases) {
    const root = await mkdtemp(join(tmpdir(), `diffguard-workspace-invalid-${invalid.name.replaceAll(' ', '-')}-`));
    let commandCount = 0;
    const manager = new WorkspaceManager({
      makeTempDir: async () => root,
      run: async () => {
        commandCount += 1;
        return { exitCode: 1, stdout: '', stderr: '', durationMs: 1 };
      },
    });
    await assert.rejects(manager.prepare({ ...remoteContext(), source: invalid.source }, 'invalid'), invalid.pattern);
    assert.equal(commandCount, 0, `${invalid.name} reached git`);
    await rm(root, { recursive: true, force: true });
  }
});

test('accepts normalized credential-free HTTPS and git-only SSH clone authorities', async () => {
  for (const source of [
    validRemoteSource({ url: 'https://example.test:443/org/repo/pull/42', cloneUrl: 'https://example.test/org/repo.git' }),
    validRemoteSource({ cloneUrl: 'ssh://git@example.test/org/repo.git' }),
  ]) {
    const root = await mkdtemp(join(tmpdir(), 'diffguard-workspace-valid-url-'));
    let commandCount = 0;
    const manager = new WorkspaceManager({
      makeTempDir: async () => root,
      run: async () => {
        commandCount += 1;
        return { exitCode: 1, stdout: '', stderr: '', durationMs: 1 };
      },
    });
    await assert.rejects(manager.prepare({ ...remoteContext(), source }, 'valid-url'), /git clone.*exit code 1/i);
    assert.equal(commandCount, 1);
    await rm(root, { recursive: true, force: true });
  }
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
  const deterministicArgs = args[0] === 'commit' ? ['-c', 'commit.gpgsign=false', ...args] : args;
  const result = await run({ bin: 'git', args: deterministicArgs, cwd, timeoutMs: 5_000 });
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

function gitLabContext(overrides: Partial<NonNullable<CollectedContext['source']>> = {}): CollectedContext {
  const source = {
    type: 'gitlab-mr' as const,
    cloneUrl: 'https://gitlab.example.test/org/repo.git',
    mrNumber: 505,
    baseRef: 'main',
    baseSha: 'base-sha',
    headRef: 'fork/story',
    headSha: 'head-sha',
    ...overrides,
  } as NonNullable<CollectedContext['source']> & { mrNumber: number };
  return {
    diffText: '',
    changedPaths: [],
    rawInput: { prUrl: 'https://gitlab.example.test/org/repo/-/merge_requests/505', contractPath: 'ai-test.yaml', mode: 'execute', browserMock: 'deny', outDir: 'reports' },
    source,
  };
}

async function createForkFixture(root: string): Promise<{ targetBare: string; forkBare: string; baseSha: string; headSha: string }> {
  const source = join(root, 'fork-source');
  const targetBare = join(root, 'target.git');
  const forkBare = join(root, 'fork.git');
  await mkdir(source);
  const run = createCommandRunner({ approvedRoots: [root] });
  await git(run, source, ['init', '-b', 'main']);
  await git(run, source, ['config', 'user.email', 'fork@example.com']);
  await git(run, source, ['config', 'user.name', 'Fork Test']);
  await writeFile(join(source, 'version.txt'), 'base\n');
  await git(run, source, ['add', 'version.txt']);
  await git(run, source, ['commit', '-m', 'base']);
  const baseSha = (await git(run, source, ['rev-parse', 'HEAD'])).stdout.trim();
  await git(run, root, ['clone', '--bare', source, targetBare]);
  await git(run, source, ['switch', '-c', 'feature']);
  await writeFile(join(source, 'version.txt'), 'fork-head\n');
  await git(run, source, ['commit', '-am', 'fork head']);
  const headSha = (await git(run, source, ['rev-parse', 'HEAD'])).stdout.trim();
  await git(run, root, ['clone', '--bare', source, forkBare]);
  return { targetBare, forkBare, baseSha, headSha };
}

function localContext(repoRoot: string): CollectedContext {
  return {
    diffText: '',
    changedPaths: [],
    rawInput: { diffPath: 'change.diff', repoRoot, contractPath: 'ai-test.yaml', mode: 'execute', browserMock: 'deny', outDir: 'reports' },
    source: { type: 'file', repoRoot },
  };
}

function trustedMetadata(options: WorkspaceManagerOptions): WorkspaceManagerOptions {
  return {
    ...options,
    trustedTestPolicy: { ...options.trustedTestPolicy, allowSyntheticMetadata: true, allowMissingSourceUrl: true },
  };
}

function worktreePath(spec: CommandSpec): string {
  const separator = spec.args.indexOf('--');
  assert(separator >= 0 && spec.args[separator + 1]);
  return spec.args[separator + 1] as string;
}

function validRemoteSource(overrides: Partial<NonNullable<CollectedContext['source']>> = {}): NonNullable<CollectedContext['source']> {
  return {
    ...remoteContext().source as NonNullable<CollectedContext['source']>,
    url: 'https://example.test/org/repo/pull/42',
    baseSha: 'a'.repeat(40),
    headSha: 'b'.repeat(40),
    ...overrides,
  };
}

function validGitLabSource(overrides: Partial<NonNullable<CollectedContext['source']>> = {}): NonNullable<CollectedContext['source']> {
  return {
    ...gitLabContext().source as NonNullable<CollectedContext['source']>,
    url: 'https://gitlab.example.test/org/repo/-/merge_requests/505',
    baseSha: 'a'.repeat(40),
    headSha: 'b'.repeat(40),
    ...overrides,
  };
}
