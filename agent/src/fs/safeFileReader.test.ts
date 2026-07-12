import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createNodeFileSystem, readBoundedRegularFile, type SafeFileSystem, type SafeFileStat } from './safeFileReader.js';

function regularStat(overrides: Partial<SafeFileStat> = {}): SafeFileStat {
  return {
    dev: 1n,
    ino: 2n,
    size: 4n,
    isFile: () => true,
    isSymbolicLink: () => false,
    ...overrides,
  };
}

test('bounded reader closes its descriptor when reading fails', async () => {
  let closed = false;
  const fs = fakeFileSystem({
    read: async () => { throw new Error('read failed'); },
    close: async () => { closed = true; },
  });

  await assert.rejects(
    readBoundedRegularFile({ path: '/repo/file', approvedRoot: '/repo', maxBytes: 8, fs }),
    /read failed/,
  );
  assert.equal(closed, true);
});

test('bounded reader rejects opened or post-read identity swaps and closes descriptors', async () => {
  let closed = 0;
  const openedSwap = fakeFileSystem({
    handleStat: regularStat({ dev: 9n, ino: 9n }),
    close: async () => { closed += 1; },
  });
  await assert.rejects(
    readBoundedRegularFile({ path: '/repo/file', approvedRoot: '/repo', maxBytes: 8, fs: openedSwap }),
    /identity changed/,
  );

  let lstatCalls = 0;
  const postSwap = fakeFileSystem({
    lstat: async () => regularStat(lstatCalls++ === 0 ? {} : { dev: 8n, ino: 8n }),
    close: async () => { closed += 1; },
  });
  await assert.rejects(
    readBoundedRegularFile({ path: '/repo/file', approvedRoot: '/repo', maxBytes: 8, fs: postSwap }),
    /identity changed/,
  );
  assert.equal(closed, 2);
});

test('bounded reader probes one extra byte and rejects file growth', async () => {
  let closed = false;
  const fs = fakeFileSystem({
    preStat: regularStat({ size: 2n }),
    handleStat: regularStat({ size: 2n }),
    read: async (buffer, offset, length) => {
      buffer.fill(65, offset, offset + length);
      return { bytesRead: length };
    },
    close: async () => { closed = true; },
  });

  await assert.rejects(
    readBoundedRegularFile({ path: '/repo/file', approvedRoot: '/repo', maxBytes: 4, fs }),
    /exceeds 4 bytes/,
  );
  assert.equal(closed, true);
});

test('bounded reader compares inode identities exactly beyond Number.MAX_SAFE_INTEGER', async () => {
  const fs = fakeFileSystem({
    preStat: regularStat({ ino: 9_007_199_254_740_992n }),
    handleStat: regularStat({ ino: 9_007_199_254_740_993n }),
  });

  await assert.rejects(
    readBoundedRegularFile({ path: '/repo/file', approvedRoot: '/repo', maxBytes: 8, fs }),
    /identity changed/,
  );
});

test('Node adapter and bounded reader expose bigint identities on a real file', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'safe-file-reader-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'input.txt');
  await writeFile(path, 'bounded');
  const fs = createNodeFileSystem();

  const pathStat = await fs.lstat(path);
  const exactDev: bigint = pathStat.dev;
  const exactIno: bigint = pathStat.ino;
  assert.equal(typeof exactDev, 'bigint');
  assert.equal(typeof exactIno, 'bigint');
  const handle = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const descriptorStat = await handle.stat();
    assert.equal(typeof descriptorStat.dev, 'bigint');
    assert.equal(typeof descriptorStat.ino, 'bigint');
  } finally {
    await handle.close();
  }

  const read = await readBoundedRegularFile({ path, approvedRoot: await realpath(root), maxBytes: 16, fs });
  assert.deepEqual({ text: read.text, bytesRead: read.bytesRead }, { text: 'bounded', bytesRead: 7 });
});

function fakeFileSystem(overrides: {
  preStat?: SafeFileStat;
  handleStat?: SafeFileStat;
  lstat?: SafeFileSystem['lstat'];
  read?: (buffer: Buffer, offset: number, length: number, position: number) => Promise<{ bytesRead: number }>;
  close?: () => Promise<void>;
} = {}): SafeFileSystem {
  const preStat = overrides.preStat ?? regularStat();
  const handleStat = overrides.handleStat ?? preStat;
  let readOnce = false;
  return {
    lstat: overrides.lstat ?? (async () => preStat),
    realpath: async (path) => path,
    open: async () => ({
      stat: async () => handleStat,
      read: overrides.read ?? (async (buffer, offset) => {
        if (readOnce) return { bytesRead: 0 };
        readOnce = true;
        buffer.write('test', offset);
        return { bytesRead: 4 };
      }),
      close: overrides.close ?? (async () => undefined),
    }),
  };
}
