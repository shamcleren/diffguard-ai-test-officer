import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createCommandRunner, type CommandRunner } from '../workspace/commandRunner.js';
import type { WorkspaceHandle } from '../workspace/workspaceManager.js';
import { GitWorktreeExecutionSandboxProvider } from './executionSandbox.js';

test('execution sandbox checks out the exact revision and contains tracked source mutation', async () => {
  const fixture = await gitFixture();
  try {
    const workspace = fakeWorkspace(fixture.root, fixture.repo, fixture.headSha);
    await mkdir(workspace.generatedDir, { recursive: true });
    await writeFile(join(workspace.generatedDir, 'generated.test.js'), 'export default true;\n');
    const provider = new GitWorktreeExecutionSandboxProvider({ run: fixture.run, nonce: () => 'nonce-one' });
    const sandbox = await provider.create(workspace, 'head', 'NATIVE-001');

    assert.equal(sandbox.revision, fixture.headSha);
    assert.equal(await readFile(join(sandbox.checkoutDir, 'version.txt'), 'utf8'), 'head\n');
    assert.equal(
      await readFile(join(sandbox.checkoutDir, '.diffguard', 'generated', 'generated.test.js'), 'utf8'),
      'export default true;\n',
    );
    await writeFile(join(sandbox.checkoutDir, 'version.txt'), 'mutated\n');

    const audit = await sandbox.auditIntegrity();
    assert.equal(audit.clean, false);
    assert.match(audit.reason ?? '', /tracked source mutation/i);
    assert.equal(await readFile(join(fixture.repo, 'version.txt'), 'utf8'), 'head\n');

    await sandbox.cleanup();
    await sandbox.cleanup();
    await assert.rejects(access(sandbox.rootDir), /ENOENT/);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('execution sandbox integrity detects generated artifact modification, addition, and symlink replacement', async () => {
  const fixture = await gitFixture();
  try {
    const workspace = fakeWorkspace(fixture.root, fixture.repo, fixture.headSha);
    await mkdir(workspace.generatedDir, { recursive: true });
    await writeFile(join(workspace.generatedDir, 'generated.test.js'), 'original\n');
    const sandbox = await new GitWorktreeExecutionSandboxProvider({ run: fixture.run, nonce: () => 'digest' })
      .create(workspace, 'head', 'NATIVE-002');
    const generated = join(sandbox.checkoutDir, '.diffguard', 'generated');
    try {
      await writeFile(join(generated, 'generated.test.js'), 'changed\n');
      assert.equal((await sandbox.auditIntegrity()).clean, false);
      await writeFile(join(generated, 'generated.test.js'), 'original\n');
      assert.equal((await sandbox.auditIntegrity()).clean, true);

      await writeFile(join(generated, 'added.js'), 'added\n');
      assert.equal((await sandbox.auditIntegrity()).clean, false);
      await unlink(join(generated, 'added.js'));
      assert.equal((await sandbox.auditIntegrity()).clean, true);

      await symlink('/tmp', join(generated, 'unsafe-link'));
      assert.equal((await sandbox.auditIntegrity()).clean, false);
    } finally {
      await sandbox.cleanup();
    }
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('execution sandbox integrity fails generically on globally wide and deeply nested generated trees', async () => {
  const fixture = await gitFixture();
  try {
    const workspace = fakeWorkspace(fixture.root, fixture.repo, fixture.headSha);
    await mkdir(workspace.generatedDir, { recursive: true });
    const sandbox = await new GitWorktreeExecutionSandboxProvider({ run: fixture.run, nonce: () => 'bounds' })
      .create(workspace, 'head', 'NATIVE-BOUNDS');
    const generated = join(sandbox.checkoutDir, '.diffguard', 'generated');
    try {
      const wide = join(generated, 'wide');
      await mkdir(wide);
      await Promise.all(Array.from({ length: 1_025 }, (_, index) => mkdir(join(wide, `d-${index}`))));
      const wideAudit = await sandbox.auditIntegrity();
      assert.equal(wideAudit.clean, false);
      assert.equal(wideAudit.failure, 'environment');
      await rm(wide, { recursive: true, force: true });
      assert.equal((await sandbox.auditIntegrity()).clean, true);

      let deep = join(generated, 'deep');
      await mkdir(deep);
      for (let depth = 0; depth < 40; depth += 1) {
        deep = join(deep, `d-${depth}`);
        await mkdir(deep);
      }
      const deepAudit = await sandbox.auditIntegrity();
      assert.equal(deepAudit.clean, false);
      assert.equal(deepAudit.failure, 'environment');
    } finally {
      await sandbox.cleanup();
    }
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('execution sandbox integrity audit has an independent deadline', async () => {
  const fixture = await gitFixture();
  try {
    const workspace = fakeWorkspace(fixture.root, fixture.repo, fixture.headSha);
    await mkdir(workspace.generatedDir, { recursive: true });
    const sandbox = await new GitWorktreeExecutionSandboxProvider({
      run: fixture.run,
      nonce: () => 'deadline',
      integrityAuditTimeoutMs: 5,
      beforeIntegrityFsOperation: async (phase) => {
        if (phase === 'audit') await new Promise((resolve) => setTimeout(resolve, 50));
      },
    }).create(workspace, 'head', 'NATIVE-DEADLINE');
    try {
      const started = Date.now();
      const audit = await sandbox.auditIntegrity();
      assert.equal(audit.clean, false);
      assert.equal(audit.failure, 'environment');
      assert(Date.now() - started < 100);
    } finally {
      await sandbox.cleanup();
    }
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('execution sandbox fails closed for local or unverified revisions', async () => {
  const fixture = await gitFixture();
  try {
    const provider = new GitWorktreeExecutionSandboxProvider({ run: fixture.run });
    await assert.rejects(provider.create({ ...fakeWorkspace(fixture.root, fixture.repo, fixture.headSha), revisions: {} }, 'head', 'NATIVE-001'), /exact revision/i);
    await assert.rejects(provider.create({ ...fakeWorkspace(fixture.root, fixture.repo, fixture.headSha), revisions: { head: 'f'.repeat(40) } }, 'head', 'NATIVE-001'), /revision|worktree/i);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

async function gitFixture(): Promise<{ root: string; repo: string; headSha: string; run: CommandRunner }> {
  const root = await mkdtemp(join(tmpdir(), 'diffguard-exec-sandbox-'));
  const repo = join(root, 'repo');
  await mkdir(repo);
  const run = createCommandRunner({ approvedRoots: [root] });
  await git(run, repo, ['init']);
  await git(run, repo, ['config', 'user.email', 'test@example.com']);
  await git(run, repo, ['config', 'user.name', 'DiffGuard']);
  await writeFile(join(repo, 'version.txt'), 'base\n');
  await git(run, repo, ['add', 'version.txt']);
  await git(run, repo, ['-c', 'commit.gpgsign=false', 'commit', '-m', 'base']);
  await writeFile(join(repo, 'version.txt'), 'head\n');
  await git(run, repo, ['-c', 'commit.gpgsign=false', 'commit', '-am', 'head']);
  const headSha = (await git(run, repo, ['rev-parse', 'HEAD'])).stdout.trim();
  return { root, repo, headSha, run };
}

async function git(run: CommandRunner, cwd: string, args: string[]) {
  const result = await run({ bin: 'git', args, cwd, timeoutMs: 10_000 });
  assert.equal(result.exitCode, 0, result.stderr);
  return result;
}

function fakeWorkspace(rootDir: string, repoDir: string, headRevision: string): WorkspaceHandle {
  return {
    rootDir, repoDir, headDir: repoDir, headRevision, revisions: { head: headRevision },
    generatedDir: join(repoDir, '.diffguard', 'generated'), source: { type: 'github-pr', prNumber: 1, cloneUrl: 'https://example.test/repo.git' },
    resolveGenerated: () => '', preflightGenerated: async () => '', removeGenerated: async () => undefined,
    markExecutionStarted: () => undefined, writeGenerated: async () => '', cleanup: async () => undefined,
  };
}
