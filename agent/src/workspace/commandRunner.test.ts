import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { createCommandRunner } from './commandRunner.js';

test('passes shell metacharacters as a literal argv value', async () => {
  const root = await mkdtemp(join(tmpdir(), 'diffguard-command-'));
  const marker = join(root, 'must-not-exist');
  const literal = `$(touch ${marker}); echo unsafe`;
  try {
    const run = createCommandRunner({ approvedRoots: [root] });
    const result = await run({
      bin: process.execPath,
      args: ['-e', 'process.stdout.write(process.argv[1])', literal],
      cwd: root,
    });

    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, literal);
    await assert.rejects(readFile(marker), /ENOENT/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('rejects cwd paths that escape an approved root through a symlink', async () => {
  const root = await mkdtemp(join(tmpdir(), 'diffguard-command-root-'));
  const outside = await mkdtemp(join(tmpdir(), 'diffguard-command-outside-'));
  try {
    await symlink(outside, join(root, 'escape'));
    const run = createCommandRunner({ approvedRoots: [root] });
    await assert.rejects(
      run({ bin: process.execPath, args: ['-e', ''], cwd: join(root, 'escape') }),
      /approved roots/i,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('bounds UTF-8 output and redacts effective environment secrets', async () => {
  const root = await mkdtemp(join(tmpdir(), 'diffguard-command-'));
  const secret = 'command-runner-super-secret';
  try {
    const run = createCommandRunner({ approvedRoots: [root], maxOutputBytes: 96 });
    const result = await run({
      bin: process.execPath,
      args: ['-e', "process.stdout.write('🙂'.repeat(100) + process.env.API_TOKEN)"],
      cwd: root,
      env: { API_TOKEN: secret },
    });

    assert(Buffer.byteLength(result.stdout, 'utf8') <= 96);
    assert.doesNotMatch(result.stdout, new RegExp(secret));
    assert.match(result.stdout, /\[REDACTED\]/);
    assert.match(result.stdout, /truncated/i);
    assert.doesNotMatch(result.stdout, /\uFFFD/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('redacts both effective and diagnostic secrets with the same environment name', async () => {
  const root = await mkdtemp(join(tmpdir(), 'diffguard-command-'));
  const effectiveSecret = 'effective-command-secret';
  const diagnosticSecret = 'diagnostic-command-secret';
  try {
    const run = createCommandRunner({ approvedRoots: [root], diagnosticEnv: { API_TOKEN: diagnosticSecret } });
    const result = await run({
      bin: process.execPath,
      args: ['-e', "process.stdout.write(process.env.API_TOKEN + ' ' + process.argv[1])", diagnosticSecret],
      cwd: root,
      env: { API_TOKEN: effectiveSecret },
    });

    assert.equal(result.stdout, '[REDACTED] [REDACTED]');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('timeout terminates the owned child and grandchild on POSIX', { skip: process.platform === 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'diffguard-command-'));
  const pidFile = join(root, 'pids.json');
  const script = [
    "const { spawn } = require('node:child_process')",
    "const { writeFileSync } = require('node:fs')",
    "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })",
    'writeFileSync(process.argv[1], JSON.stringify({ root: process.pid, grandchild: child.pid }))',
    'setInterval(() => {}, 1000)',
  ].join(';');
  try {
    const run = createCommandRunner({ approvedRoots: [root] });
    const result = await run({ bin: process.execPath, args: ['-e', script, pidFile], cwd: root, timeoutMs: 100 });
    const pids = JSON.parse(await readFile(pidFile, 'utf8')) as { root: number; grandchild: number };

    assert.equal(result.timedOut, true);
    assert.equal(isRunning(pids.root), false);
    assert.equal(isRunning(pids.grandchild), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('external abort terminates the owned process group and rejects without returning a result', { skip: process.platform === 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'diffguard-command-abort-'));
  const pidFile = join(root, 'pid');
  try {
    const run = createCommandRunner({ approvedRoots: [root] });
    const controller = new AbortController();
    const execution = run({
      bin: process.execPath,
      args: ['-e', "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)", pidFile],
      cwd: root,
      timeoutMs: 2_000,
      signal: controller.signal,
    });
    for (let attempt = 0; attempt < 50; attempt += 1) {
      try {
        await readFile(pidFile, 'utf8');
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
    }
    const started = Date.now();
    controller.abort();
    await assert.rejects(execution, /aborted/i);
    assert(Date.now() - started < 1_000);
    const pid = Number.parseInt(await readFile(pidFile, 'utf8'), 10);
    assert.equal(isRunning(pid), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a process that exits successfully after the deadline is still timed out', async () => {
  const root = await mkdtemp(join(tmpdir(), 'diffguard-command-'));
  try {
    const run = createCommandRunner({ approvedRoots: [root] });
    const result = await run({
      bin: process.execPath,
      args: ['-e', "process.on('SIGTERM', () => setTimeout(() => process.exit(0), 10)); setTimeout(() => process.exit(0), 200)"],
      cwd: root,
      timeoutMs: 30,
    });

    assert.equal(result.exitCode, 0);
    assert.equal(result.timedOut, true);
    assert(result.durationMs >= 30);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('successful root exit waits for and terminates an ignored-stdio grandchild process group', { skip: process.platform === 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'diffguard-command-drain-'));
  const pidFile = join(root, 'grandchild.pid');
  let grandchildPid: number | undefined;
  const script = [
    "const { spawn } = require('node:child_process')",
    "const { writeFileSync } = require('node:fs')",
    "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })",
    'child.unref()',
    'writeFileSync(process.argv[1], String(child.pid))',
  ].join(';');
  try {
    const run = createCommandRunner({ approvedRoots: [root] });
    const result = await run({ bin: process.execPath, args: ['-e', script, pidFile], cwd: root, timeoutMs: 2_000 });
    grandchildPid = Number.parseInt(await readFile(pidFile, 'utf8'), 10);

    assert.equal(result.exitCode, 0);
    assert.equal(result.timedOut, undefined);
    assert.equal(isRunning(grandchildPid), false);
  } finally {
    if (grandchildPid && isRunning(grandchildPid)) {
      try {
        process.kill(grandchildPid, 'SIGKILL');
      } catch {
        // Best-effort test cleanup for the regression's intentionally leaked child.
      }
    }
    await rm(root, { recursive: true, force: true });
  }
});

test('rejects newlines and NUL bytes in command fields', async () => {
  const root = await mkdtemp(join(tmpdir(), 'diffguard-command-'));
  try {
    const run = createCommandRunner({ approvedRoots: [root] });
    await assert.rejects(run({ bin: 'node\nunsafe', args: [], cwd: root }), /newline/i);
    await assert.rejects(run({ bin: process.execPath, args: ['bad\0arg'], cwd: root }), /NUL/i);
    await assert.rejects(run({ bin: process.execPath, args: [], cwd: root, env: { 'BAD\nKEY': 'value' } }), /newline/i);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('rejects malformed runtime command shapes before spawning', async () => {
  const root = await mkdtemp(join(tmpdir(), 'diffguard-command-shape-'));
  try {
    const run = createCommandRunner({ approvedRoots: [root] });
    await assert.rejects(run({ bin: process.execPath, args: [123] as unknown as string[], cwd: root }), /argument.*string/i);
    await assert.rejects(run({ bin: process.execPath, args: [], cwd: '' }), /cwd.*non-empty/i);
    await assert.rejects(run({ bin: process.execPath, args: [], cwd: root, env: { 'BAD=KEY': 'value' } }), /environment name.*=/i);
    await assert.rejects(run({ bin: process.execPath, args: [], cwd: root, env: { OK: 123 } as unknown as Record<string, string> }), /environment value.*string/i);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('spawn failure rejects with one stable sanitized diagnostic', async () => {
  const root = await mkdtemp(join(tmpdir(), 'diffguard-command-spawn-'));
  try {
    const run = createCommandRunner({ approvedRoots: [root] });
    await assert.rejects(
      run({ bin: join(root, 'missing-executable'), args: [], cwd: root }),
      /unable to spawn.*missing-executable/i,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}
