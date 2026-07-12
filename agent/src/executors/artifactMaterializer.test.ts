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
  assert.match(records[0]?.sha256 ?? '', /^[a-f0-9]{64}$/);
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
  } as Pick<WorkspaceHandle, 'generatedDir' | 'preflightGenerated' | 'resolveGenerated' | 'writeGenerated'>;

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
  } as Pick<WorkspaceHandle, 'generatedDir' | 'baseGeneratedDir' | 'preflightGenerated' | 'resolveGenerated' | 'writeGenerated'>;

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
