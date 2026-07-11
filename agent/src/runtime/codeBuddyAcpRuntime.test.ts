import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { z } from 'zod';
import { CodeBuddyAcpRuntime } from './codeBuddyAcpRuntime.js';

const fakeAgent = fileURLToPath(new URL('./fixtures/fakeAcpAgent.mjs', import.meta.url));
const responseSchema = z.object({ ok: z.boolean() });

test('streams structured JSON and denies ACP permission requests without client capabilities', async () => {
  const runtime = createRuntime();
  try {
    assert.deepEqual(await runtime.connect(), { protocol: 'acp-v1', loadSession: true, prompt: true });
    const result = await runtime.generateStructured({
      task: 'fake-success',
      systemPrompt: 'Act as a deterministic test agent.',
      userPrompt: 'Return the result.',
      schema: responseSchema,
    });

    assert.deepEqual(result.value, { ok: true });
    assert.equal(result.sessionId, 'fake-session');
    assert(result.events.some((event) => event.type === 'message' && event.text === '{"ok":true}'));
    assert(result.events.some((event) => event.type === 'permission' && event.outcome === 'denied'));
    assert(result.events.some((event) => event.type === 'tool-call'));
    assert(result.events.some((event) => event.type === 'usage'));
    assert(result.events.some((event) => event.type === 'thought' && event.text === 'client-capabilities-empty'));
  } finally {
    await runtime.dispose();
  }
});

test('connect and dispose are idempotent', async () => {
  const runtime = createRuntime();
  const [first, second] = await Promise.all([runtime.connect(), runtime.connect()]);
  assert.deepEqual(first, second);
  await Promise.all([runtime.dispose(), runtime.dispose()]);
});

test('accepts one JSON document wrapped in a json markdown fence', async () => {
  const runtime = createRuntime(['--fenced']);
  try {
    const result = await runtime.generateStructured({
      task: 'fenced-json',
      systemPrompt: 'Return JSON.',
      userPrompt: 'Use a fence.',
      schema: responseSchema,
    });
    assert.deepEqual(result.value, { ok: true });
  } finally {
    await runtime.dispose();
  }
});

test('times out a hanging prompt and leaves no fake child process', async (context) => {
  const directory = await createTempDirectory(context);
  const pidFile = join(directory, 'fake.pid');
  const runtime = createRuntime(['--hang'], 150, { FAKE_ACP_PID_FILE: pidFile });
  const startedAt = Date.now();

  await assert.rejects(
    runtime.generateStructured({
      task: 'hanging-task',
      systemPrompt: 'Return JSON.',
      userPrompt: 'Hang.',
      schema: responseSchema,
    }),
    /timed out after 150ms/,
  );
  assert(Date.now() - startedAt < 2_000, 'timeout exceeded bounded wall time');
  await runtime.dispose();

  const pid = Number(await readFile(pidFile, 'utf8'));
  await waitForProcessExit(pid);
  assert.equal(isProcessRunning(pid), false);
});

test('reports task-specific invalid JSON and schema errors and still disposes', async () => {
  for (const [mode, task, pattern] of [
    ['--invalid', 'invalid-json-task', /invalid JSON.*invalid-json-task/i],
    ['--schema', 'invalid-schema-task', /schema validation.*invalid-schema-task/i],
  ] as const) {
    const runtime = createRuntime([mode]);
    try {
      await assert.rejects(
        runtime.generateStructured({
          task,
          systemPrompt: 'Return JSON.',
          userPrompt: 'Return an invalid response.',
          schema: responseSchema,
        }),
        pattern,
      );
    } finally {
      await runtime.dispose();
    }
  }
});

test('includes a bounded stderr tail when the ACP child exits abnormally', async () => {
  const runtime = createRuntime(['--exit']);
  try {
    await assert.rejects(
      runtime.generateStructured({
        task: 'abnormal-exit',
        systemPrompt: 'Return JSON.',
        userPrompt: 'Exit.',
        schema: responseSchema,
      }),
      (error: unknown) => {
        assert(error instanceof Error);
        assert.match(error.message, /CodeBuddy ACP process exited.*23/i);
        assert.match(error.message, /FAKE_FATAL_CONTEXT/);
        assert(error.message.length < 10_000, 'stderr context must remain bounded');
        return true;
      },
    );
  } finally {
    await runtime.dispose();
  }
});

function createRuntime(
  args: string[] = [],
  timeoutMs = 2_000,
  env?: Record<string, string>,
): CodeBuddyAcpRuntime {
  return new CodeBuddyAcpRuntime({
    command: process.execPath,
    args: [fakeAgent, ...args],
    cwd: process.cwd(),
    timeoutMs,
    env,
  });
}

async function createTempDirectory(context: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'diffguard-acp-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function waitForProcessExit(pid: number): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (isProcessRunning(pid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}
