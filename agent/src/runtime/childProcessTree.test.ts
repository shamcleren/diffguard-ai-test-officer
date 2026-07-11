import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { spawnOwnedProcessTree, terminateOwnedProcessTree } from './childProcessTree.js';

test('terminates an owned child and its long-lived descendant', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'diffguard-tree-'));
  const pidFile = join(directory, 'pids.json');
  const script = [
    "const { spawn } = require('node:child_process')",
    "const { writeFileSync } = require('node:fs')",
    "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })",
    'writeFileSync(process.argv[1], JSON.stringify({ root: process.pid, grandchild: child.pid }))',
    'setInterval(() => {}, 1000)',
  ].join(';');
  const child = spawnOwnedProcessTree(process.execPath, ['-e', script, pidFile], {
    cwd: process.cwd(),
    env: process.env,
  });
  try {
    const pids = await readPids(pidFile);
    await terminateOwnedProcessTree(child, 300);
    await waitForExit(pids.root);
    await waitForExit(pids.grandchild);
    assert.equal(isRunning(pids.root), false);
    assert.equal(isRunning(pids.grandchild), false);
  } finally {
    await terminateOwnedProcessTree(child, 300).catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  }
});

test('cleanup accepts an owned process that has already closed', async () => {
  const child = spawnOwnedProcessTree(process.execPath, ['-e', 'process.exit(23)'], {
    cwd: process.cwd(),
    env: process.env,
  });
  await new Promise<void>((resolve) => child.once('close', () => resolve()));
  await terminateOwnedProcessTree(child, 100);
});

async function readPids(path: string): Promise<{ root: number; grandchild: number }> {
  const deadline = Date.now() + 1_000;
  while (Date.now() < deadline) {
    try {
      return JSON.parse(await readFile(path, 'utf8')) as { root: number; grandchild: number };
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  throw new Error('Timed out waiting for process tree PID file.');
}

async function waitForExit(pid: number): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (isRunning(pid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}
