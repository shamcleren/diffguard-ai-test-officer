import assert from 'node:assert/strict';
import { access, lstat, mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { CollectedContext } from '../collectors/contextCollector.js';
import type { GeneratedArtifact } from '../planners/testPlan.js';
import { WorkspaceManager, type WorkspaceHandle } from '../workspace/workspaceManager.js';
import { materializeArtifacts } from './artifactMaterializer.js';

test('materializer writes only through WorkspaceHandle generated storage and returns deterministic SHA audit', async (t) => {
  const fixture = await localWorkspace(t);
  const records = await materializeArtifacts([
    artifact('tests/z.spec.ts', 'export const z = true;', 'test'),
    artifact('fixtures/a.json', '{"ok":true}', 'fixture'),
  ], fixture.workspace);

  assert.equal(await readFile(join(fixture.workspace.generatedDir, 'tests/z.spec.ts'), 'utf8'), 'export const z = true;');
  assert.deepEqual(records.map(({ relativePath, size, purpose }) => ({ relativePath, size, purpose })), [
    { relativePath: 'fixtures/a.json', size: 11, purpose: 'fixture' },
    { relativePath: 'tests/z.spec.ts', size: 22, purpose: 'test' },
  ]);
  assert.equal(records[0]?.sha256, '4062edaf750fb8074e7e83e0c9028c94e32468a8b6f1614774328ef045150f93');
  assert.equal((await lstat(join(fixture.workspace.generatedDir, 'tests/z.spec.ts'))).mode & 0o777, 0o600);
  await assert.rejects(access(join(fixture.root, 'tests/z.spec.ts')), /ENOENT/);
});

test('materializer prevalidates every artifact before any write', async () => {
  const writes: string[] = [];
  const workspace = {
    generatedDir: '/approved/generated',
    resolveGenerated(relativePath: string) { return join('/approved/generated', relativePath); },
    async preflightGenerated(relativePath: string) { return join('/approved/generated', relativePath); },
    async writeGenerated(relativePath: string) { writes.push(relativePath); return join('/approved/generated', relativePath); },
    async removeGenerated() {},
  } as Pick<WorkspaceHandle, 'generatedDir' | 'preflightGenerated' | 'resolveGenerated' | 'writeGenerated' | 'removeGenerated'>;

  await assert.rejects(
    materializeArtifacts([artifact('valid.ts'), artifact('../escape.ts')], workspace),
    /outside generated directory|generated artifact path/i,
  );
  assert.deepEqual(writes, []);
  await assert.rejects(
    materializeArtifacts([artifact('same.ts'), artifact('same.ts')], workspace),
    /duplicate generated artifact path/i,
  );
  assert.deepEqual(writes, []);
});

test('materializer rejects absolute, NUL, excessive, and symlink-directed artifacts without leaking content', async (t) => {
  const fixture = await localWorkspace(t);
  const outside = await mkdtemp(join(tmpdir(), 'artifact-outside-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await symlink(outside, join(fixture.workspace.generatedDir, 'linked'));

  for (const relativePath of ['/tmp/escape.ts', '../escape.ts', 'bad\0name.ts', 'linked/escape.ts']) {
    await assert.rejects(
      materializeArtifacts([artifact(relativePath, 'ultra-secret-content')], fixture.workspace),
      (error: unknown) => error instanceof Error
        && /generated|absolute|parent|symlink|escape|invalid/i.test(error.message)
        && !error.message.includes('ultra-secret-content'),
    );
  }
  await assert.rejects(
    materializeArtifacts([artifact('huge.ts', 'x'.repeat(300_000))], fixture.workspace),
    /size|limit/i,
  );
});

test('materializer audit order and hashes are deterministic regardless of input order', async (t) => {
  const first = await localWorkspace(t);
  const second = await localWorkspace(t);
  const artifacts = [artifact('b.ts', 'b'), artifact('a.ts', 'a')];
  const firstRecords = await materializeArtifacts(artifacts, first.workspace);
  const secondRecords = await materializeArtifacts([...artifacts].reverse(), second.workspace);
  assert.deepEqual(firstRecords, secondRecords);
});

test('materializer uses the base generated boundary for base revision writes', async () => {
  const writes: Array<{ path: string; revision: string | undefined }> = [];
  const workspace = {
    generatedDir: '/approved/head-generated',
    baseGeneratedDir: '/approved/base-generated',
    resolveGenerated(relativePath: string, revision?: string) {
      return join(revision === 'base' ? '/approved/base-generated' : '/approved/head-generated', relativePath);
    },
    async preflightGenerated(relativePath: string, revision?: string) {
      return join(revision === 'base' ? '/approved/base-generated' : '/approved/head-generated', relativePath);
    },
    async writeGenerated(relativePath: string, _content: string | Uint8Array, revision?: string) {
      writes.push({ path: relativePath, revision });
      return join(revision === 'base' ? '/approved/base-generated' : '/approved/head-generated', relativePath);
    },
    async removeGenerated() {},
  } as Pick<WorkspaceHandle, 'generatedDir' | 'baseGeneratedDir' | 'preflightGenerated' | 'resolveGenerated' | 'writeGenerated' | 'removeGenerated'>;

  await materializeArtifacts([artifact('tests/base.ts')], workspace, 'base');
  assert.deepEqual(writes, [{ path: 'tests/base.ts', revision: 'base' }]);
});

test('materializer detects every existing target before its first artifact write', async (t) => {
  const fixture = await localWorkspace(t);
  await fixture.workspace.writeGenerated('z-existing.ts', 'occupied');

  await assert.rejects(
    materializeArtifacts([artifact('a-new.ts', 'new'), artifact('z-existing.ts', 'replace')], fixture.workspace),
    /exist|generated workspace/i,
  );
  await assert.rejects(access(join(fixture.workspace.generatedDir, 'a-new.ts')), /ENOENT/);
  assert.equal(await readFile(join(fixture.workspace.generatedDir, 'z-existing.ts'), 'utf8'), 'occupied');
});

test('materializer path and symlink preflight failures happen before any artifact write', async (t) => {
  const fixture = await localWorkspace(t);
  const outside = await mkdtemp(join(tmpdir(), 'artifact-preflight-outside-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await symlink(outside, join(fixture.workspace.generatedDir, 'linked'));

  await assert.rejects(
    materializeArtifacts([artifact('a-new.ts', 'new'), artifact('linked/escape.ts', 'escape')], fixture.workspace),
    /symlink|escape|generated/i,
  );
  await assert.rejects(access(join(fixture.workspace.generatedDir, 'a-new.ts')), /ENOENT/);
});

test('materializer rejects ASCII case-folded path collisions before writing', async (t) => {
  for (const paths of [
    ['tests/A.spec.ts', 'tests/a.spec.ts'],
  ]) {
    const fixture = await localWorkspace(t);
    await assert.rejects(materializeArtifacts(paths.map((path) => artifact(path)), fixture.workspace), /collision|duplicate/i);
    for (const path of paths) await assert.rejects(access(join(fixture.workspace.generatedDir, path)), /ENOENT/);
  }
});

test('materializer rolls back an attempted path when publication succeeds before write rejects', async () => {
  const files = new Set<string>();
  const removed: string[] = [];
  const workspace = rollbackWorkspace({
    async write(relativePath) {
      files.add(relativePath);
      throw new Error('post-publish cleanup failed');
    },
    async remove(relativePath) { removed.push(relativePath); files.delete(relativePath); },
  });
  await assert.rejects(materializeArtifacts([artifact('published.ts')], workspace), /materialize/i);
  assert.deepEqual(removed, ['published.ts']);
  assert.deepEqual([...files], []);
});

test('materializer rolls back earlier writes when a later write fails', async () => {
  const files = new Set<string>();
  let writes = 0;
  const workspace = rollbackWorkspace({
    async write(relativePath) {
      writes += 1;
      if (writes === 2) throw new Error('secret-write-failure');
      files.add(relativePath);
    },
    async remove(relativePath) { files.delete(relativePath); },
  });

  await assert.rejects(
    materializeArtifacts([artifact('a.ts', 'first-secret'), artifact('b.ts', 'second-secret')], workspace),
    (error: unknown) => error instanceof Error
      && /materialize/i.test(error.message)
      && !error.message.includes('secret'),
  );
  assert.deepEqual([...files], []);
});

test('materializer combines generic write and rollback failures without content leakage', async () => {
  let writes = 0;
  const workspace = rollbackWorkspace({
    async write() {
      writes += 1;
      if (writes === 2) throw new Error('second-content-secret');
    },
    async remove() { throw new Error('rollback-content-secret'); },
  });
  await assert.rejects(
    materializeArtifacts([artifact('a.ts', 'first-content-secret'), artifact('b.ts', 'second-content-secret')], workspace),
    (error: unknown) => error instanceof AggregateError
      && /rollback/i.test(error.message)
      && !JSON.stringify(error, Object.getOwnPropertyNames(error)).includes('content-secret'),
  );
});

function artifact(relativePath: string, content = 'export {};', purpose: GeneratedArtifact['purpose'] = 'test'): GeneratedArtifact {
  return { relativePath, content, purpose };
}

async function localWorkspace(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'artifact-materializer-'));
  const workspace = await new WorkspaceManager().prepare(localContext(root), 'artifacts');
  t.after(async () => {
    await workspace.cleanup().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  });
  return { root, workspace };
}

function localContext(repoRoot: string): CollectedContext {
  return {
    diffText: '',
    changedPaths: [],
    rawInput: { diffPath: 'change.diff', repoRoot, contractPath: 'auto', mode: 'execute', browserMock: 'deny', outDir: 'reports' },
    source: { type: 'file', repoRoot },
  };
}

function rollbackWorkspace(callbacks: {
  write(relativePath: string): Promise<void>;
  remove(relativePath: string): Promise<void>;
}): Pick<WorkspaceHandle, 'generatedDir' | 'baseGeneratedDir' | 'preflightGenerated' | 'writeGenerated' | 'removeGenerated'> {
  return {
    generatedDir: '/approved/generated',
    async preflightGenerated(relativePath) { return join('/approved/generated', relativePath); },
    async writeGenerated(relativePath) { await callbacks.write(relativePath); return join('/approved/generated', relativePath); },
    async removeGenerated(relativePath) { await callbacks.remove(relativePath); },
  };
}
