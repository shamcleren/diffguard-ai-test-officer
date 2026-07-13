import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import {
  CHECKOUT_EVIDENCE_LIMITS,
  collectCheckoutEvidenceFromWorkspace,
  isTrustedCheckoutEvidence,
} from './checkoutEvidence.js';

const HEAD = '7fa9be41159280bbd2d63b3a93dc4d2bbd031df4';
const HEAD_SHA256 = 'a'.repeat(64);

test('collects sorted branded evidence only from the exact workspace revision', async (t) => {
  const root = await temporaryDirectory(t);
  await write(root, 'z/view.vue', '<template>z</template>');
  await write(root, 'a/api.ts', 'export const api = true;');

  const evidence = await collectCheckoutEvidenceFromWorkspace(
    workspace(root), HEAD, ['z/view.vue', 'a/api.ts'],
  );

  assert.equal(evidence.revision, HEAD);
  assert.deepEqual(evidence.relevantFileClips.map((clip) => clip.path), ['a/api.ts', 'z/view.vue']);
  assert.equal(isTrustedCheckoutEvidence(evidence), true);
  assert.equal(isTrustedCheckoutEvidence({
    revision: HEAD,
    relevantFileClips: evidence.relevantFileClips,
  }), false, 'a caller-created lookalike cannot acquire the module-private brand');
});

test('accepts full SHA-1 and SHA-256 object IDs but rejects cross-length mismatches and invalid lengths', async (t) => {
  const root = await temporaryDirectory(t);
  await write(root, 'safe.ts', 'safe');

  for (const oid of [HEAD, HEAD_SHA256]) {
    const evidence = await collectCheckoutEvidenceFromWorkspace(workspace(root, oid), oid, ['safe.ts']);
    assert.equal(evidence.revision, oid);
  }
  await assert.rejects(
    collectCheckoutEvidenceFromWorkspace(workspace(root, HEAD_SHA256), HEAD, ['safe.ts']),
    /revision does not match/,
  );
  await assert.rejects(
    collectCheckoutEvidenceFromWorkspace(workspace(root, HEAD), HEAD_SHA256, ['safe.ts']),
    /revision does not match/,
  );
  for (const invalid of ['a'.repeat(39), 'a'.repeat(41), 'a'.repeat(63), 'a'.repeat(65), `${'a'.repeat(39)}g`]) {
    await assert.rejects(
      collectCheckoutEvidenceFromWorkspace(workspace(root, invalid), invalid, ['safe.ts']),
      /revision does not match/,
    );
  }
});

test('rejects revision mismatch, portable-path escapes, duplicates, and excessive path counts', async (t) => {
  const root = await temporaryDirectory(t);
  await write(root, 'safe.ts', 'safe');

  await assert.rejects(
    collectCheckoutEvidenceFromWorkspace(workspace(root, '0'.repeat(40)), HEAD, ['safe.ts']),
    /revision does not match/,
  );
  for (const path of ['../outside.ts', '/absolute.ts', 'dir//file.ts', 'dir/./file.ts', 'bad\0.ts']) {
    await assert.rejects(collectCheckoutEvidenceFromWorkspace(workspace(root), HEAD, [path]), /path/);
  }
  await assert.rejects(
    collectCheckoutEvidenceFromWorkspace(workspace(root), HEAD, ['safe.ts', 'safe.ts']),
    /unique/,
  );
  await assert.rejects(
    collectCheckoutEvidenceFromWorkspace(
      workspace(root), HEAD,
      Array.from({ length: CHECKOUT_EVIDENCE_LIMITS.files + 1 }, (_, index) => `file-${index}.ts`),
    ),
    /path count/,
  );
});

test('rejects symlinks, single-file oversize, and aggregate evidence overflow', async (t) => {
  const root = await temporaryDirectory(t);
  const outside = await temporaryDirectory(t);
  await write(outside, 'secret.ts', 'secret');
  await symlink(join(outside, 'secret.ts'), join(root, 'linked.ts'));
  await assert.rejects(
    collectCheckoutEvidenceFromWorkspace(workspace(root), HEAD, ['linked.ts']),
    /could not be read safely/,
  );

  await write(root, 'oversize.ts', 'x'.repeat(CHECKOUT_EVIDENCE_LIMITS.fileBytes + 1));
  await assert.rejects(
    collectCheckoutEvidenceFromWorkspace(workspace(root), HEAD, ['oversize.ts']),
    /could not be read safely/,
  );

  const aggregatePaths: string[] = [];
  for (let index = 0; index < 5; index += 1) {
    const path = `aggregate-${index}.ts`;
    aggregatePaths.push(path);
    await write(root, path, 'a'.repeat(14 * 1024));
  }
  await assert.rejects(
    collectCheckoutEvidenceFromWorkspace(workspace(root), HEAD, aggregatePaths),
    /aggregate byte limit/,
  );
});

function workspace(headDir: string, head: string = HEAD) {
  return { headDir, revisions: { head } };
}

async function temporaryDirectory(t: { after(callback: () => Promise<void>): void }): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'checkout-evidence-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function write(root: string, path: string, content: string): Promise<void> {
  const target = join(root, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content, 'utf8');
}
