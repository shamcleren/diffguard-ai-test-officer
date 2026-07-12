import assert from 'node:assert/strict';
import test from 'node:test';
import { readBoundedRegularFile, type SafeFileSystem, type SafeFileStat } from './safeFileReader.js';

function regularStat(overrides: Partial<SafeFileStat> = {}): SafeFileStat {
  return {
    dev: 1,
    ino: 2,
    size: 4,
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
    handleStat: regularStat({ dev: 9, ino: 9 }),
    close: async () => { closed += 1; },
  });
  await assert.rejects(
    readBoundedRegularFile({ path: '/repo/file', approvedRoot: '/repo', maxBytes: 8, fs: openedSwap }),
    /identity changed/,
  );

  let lstatCalls = 0;
  const postSwap = fakeFileSystem({
    lstat: async () => regularStat(lstatCalls++ === 0 ? {} : { dev: 8, ino: 8 }),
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
    preStat: regularStat({ size: 2 }),
    handleStat: regularStat({ size: 2 }),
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
