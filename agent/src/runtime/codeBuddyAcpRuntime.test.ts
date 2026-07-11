import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { z } from 'zod';
import { CodeBuddyAcpRuntime, CodeBuddyAcpRuntimeError } from './codeBuddyAcpRuntime.js';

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
    assert.equal(result.rawText, '{"ok":true}');
    assert.deepEqual(
      result.events.flatMap((event) => event.type === 'message' ? [event.text] : []),
      ['{"ok":', 'true}'],
    );
    assert.deepEqual(
      result.events
        .filter((event) => event.type === 'permission')
        .map((event) => [event.id, event.outcome])
        .sort(),
      [['fake-tool-1', 'denied'], ['fake-tool-2', 'denied']],
    );
    assert(result.events.some((event) => event.type === 'tool-call'));
    assert(result.events.some((event) => event.type === 'usage'
      && event.contextTokens === 7
      && event.contextWindowTokens === 100
      && event.inputTokens === undefined));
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

test('fails fast on win32 before spawning the ACP child', () => {
  assert.throws(
    () => new CodeBuddyAcpRuntime({
      command: '/definitely/not/a/real/codebuddy',
      args: [],
      cwd: process.cwd(),
      timeoutMs: 1_000,
    }, 'win32'),
    /CodeBuddy ACP stdio runtime currently requires POSIX process-group support/,
  );
});

test('rejects non-positive output, line, and event limits', () => {
  for (const limits of [
    { maxStructuredOutputBytes: 0 },
    { maxAcpLineBytes: 0 },
    { maxEventCount: 0 },
    { maxEventBytes: 0 },
  ]) {
    assert.throws(() => createRuntime([], 1_000, {}, limits), /must be a positive safe integer/i);
  }
});

test('rejects event budgets that cannot retain warning and critical audit events', () => {
  for (const [limits, expected] of [
    [{ maxEventCount: 1 }, /maxEventCount must be at least 2/i],
    [{ maxEventBytes: 2_047 }, /maxEventBytes must be at least 2048/i],
  ] as const) {
    assert.throws(() => createRuntime([], 1_000, {}, limits), expected);
  }
});

test('accepts the exact event budget minimum', () => {
  assert.doesNotThrow(() => createRuntime([], 1_000, {}, { maxEventCount: 2, maxEventBytes: 2_048 }));
});

test('exposes initialize failures as normalized connection errors', async () => {
  const runtime = createRuntime(['--initialize-error']);
  try {
    await assert.rejects(runtime.connect(), (error: unknown) => {
      assert(error instanceof CodeBuddyAcpRuntimeError);
      assert.match(error.message, /connection failed/i);
      assert.match(error.message, /FAKE_INITIALIZE_ERROR/);
      assert.match(error.message, /INITIALIZE_ERROR_STDERR/);
      assert(error.events.some((event) => event.type === 'error'
        && event.message.includes('FAKE_INITIALIZE_ERROR')));
      return true;
    });
  } finally {
    await runtime.dispose();
  }
});

test('connect times out initialization and terminates the fake process', async (context) => {
  const directory = await createTempDirectory(context);
  const pidFile = join(directory, 'fake.pid');
  const runtime = createRuntime(['--initialize-hang'], 500, { FAKE_ACP_PID_FILE: pidFile });
  const startedAt = Date.now();
  try {
    await assert.rejects(runtime.connect(), /timed out after 500ms/i);
    assert(Date.now() - startedAt < 800, 'connect deadline did not reject promptly');
    const pid = Number(await readFile(pidFile, 'utf8'));
    await waitForProcessExit(pid);
    assert.equal(isProcessRunning(pid), false);
  } finally {
    await runtime.dispose();
  }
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

test('cancel is idempotent and promptly settles an active hanging turn', async (context) => {
  const directory = await createTempDirectory(context);
  const pidFile = join(directory, 'fake.pid');
  const readyFile = join(directory, 'hang.ready');
  const cancelCountFile = join(directory, 'cancel.count');
  const runtime = createRuntime(['--hang'], 2_000, {
    FAKE_ACP_PID_FILE: pidFile,
    FAKE_ACP_HANG_READY_FILE: readyFile,
    FAKE_ACP_CANCEL_COUNT_FILE: cancelCountFile,
  });
  const turn = runtime.generateStructured({
    task: 'cancelled-task',
    systemPrompt: 'Return JSON.',
    userPrompt: 'Hang.',
    schema: responseSchema,
  });
  try {
    await waitForFile(readyFile);
    const cancelStartedAt = Date.now();
    await Promise.all([runtime.cancel('test'), runtime.cancel('test')]);
    await assert.rejects(turn, (error: unknown) => {
      assert(error instanceof CodeBuddyAcpRuntimeError);
      assert.match(error.message, /cancelled-task.*cancelled/i);
      assert(error.events.some((event) => event.type === 'warning' && event.message.includes('test')));
      return true;
    });
    assert(Date.now() - cancelStartedAt < 500, 'cancel did not settle promptly');
    await waitForFile(cancelCountFile);
    assert.equal(await readFile(cancelCountFile, 'utf8'), '1');
  } finally {
    await runtime.dispose();
  }
  const pid = Number(await readFile(pidFile, 'utf8'));
  await waitForProcessExit(pid);
  assert.equal(isProcessRunning(pid), false);
});

for (const mode of ['--cancel-ignored', '--end-after-cancel', '--cancel-before-session'] as const) {
  test(`local cancellation wins for ${mode}`, async (context) => {
    const directory = await createTempDirectory(context);
    const pidFile = join(directory, 'fake.pid');
    const readyFile = join(directory, 'hang.ready');
    const runtime = createRuntime([mode], 2_000, {
      FAKE_ACP_PID_FILE: pidFile,
      FAKE_ACP_HANG_READY_FILE: readyFile,
    });
    const turn = runtime.generateStructured({
      task: 'canonical-cancel-task',
      systemPrompt: 'Return JSON.',
      userPrompt: 'Wait.',
      schema: responseSchema,
    });
    try {
      await waitForFile(readyFile);
      const startedAt = Date.now();
      await Promise.all([runtime.cancel('canonical-reason'), runtime.cancel('ignored-repeat')]);
      await assert.rejects(turn, /canonical-cancel-task.*cancelled.*canonical-reason/i);
      assert(Date.now() - startedAt < 500, 'local cancellation was not bounded');
    } finally {
      await runtime.dispose();
    }
    const pid = Number(await readFile(pidFile, 'utf8'));
    await waitForProcessExit(pid);
    assert.equal(isProcessRunning(pid), false);
  });
}

test('unexpected stdout EOF terminates a still-live fake process', async (context) => {
  const directory = await createTempDirectory(context);
  const pidFile = join(directory, 'fake.pid');
  const runtime = createRuntime(['--stdout-eof-live'], 1_000, { FAKE_ACP_PID_FILE: pidFile });
  try {
    await assert.rejects(generate(runtime, 'stdout-eof'), /connection closed|stdout|EOF/i);
  } finally {
    await runtime.dispose();
  }
  const pid = Number(await readFile(pidFile, 'utf8'));
  await waitForProcessExit(pid);
  assert.equal(isProcessRunning(pid), false);
});

test('timeout terminates the fake agent grandchild process tree', async (context) => {
  const directory = await createTempDirectory(context);
  const treeFile = join(directory, 'tree.json');
  const runtime = createRuntime(['--grandchild'], 150, { FAKE_ACP_TREE_PID_FILE: treeFile });
  try {
    await assert.rejects(generate(runtime, 'grandchild-timeout'), /timed out after 150ms/i);
  } finally {
    await runtime.dispose();
  }
  const pids = JSON.parse(await readFile(treeFile, 'utf8')) as { root: number; grandchild: number };
  await waitForProcessExit(pids.root);
  await waitForProcessExit(pids.grandchild);
  assert.equal(isProcessRunning(pids.root), false);
  assert.equal(isProcessRunning(pids.grandchild), false);
});

test('rejects excessive structured output and cleans up the fake process', async (context) => {
  const directory = await createTempDirectory(context);
  const pidFile = join(directory, 'fake.pid');
  const runtime = createRuntime(['--excessive-output'], 1_000, { FAKE_ACP_PID_FILE: pidFile }, {
    maxStructuredOutputBytes: 64,
  });
  try {
    await assert.rejects(generate(runtime, 'excessive-output'), /structured output exceeded 64 bytes/i);
  } finally {
    await runtime.dispose();
  }
  const pid = Number(await readFile(pidFile, 'utf8'));
  await waitForProcessExit(pid);
  assert.equal(isProcessRunning(pid), false);
});

test('rejects an over-limit ACP line and cleans up the fake process', async (context) => {
  const directory = await createTempDirectory(context);
  const pidFile = join(directory, 'fake.pid');
  const runtime = createRuntime(['--giant-line'], 1_000, { FAKE_ACP_PID_FILE: pidFile }, { maxAcpLineBytes: 128 });
  try {
    await assert.rejects(generate(runtime, 'giant-line'), /ACP stdout line exceeded 128 bytes/i);
  } finally {
    await runtime.dispose();
  }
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

test('exposes prompt handler failures as normalized task-specific runtime errors', async () => {
  const runtime = createRuntime(['--handler-error']);
  try {
    await assert.rejects(
      runtime.generateStructured({
        task: 'handler-error-task',
        systemPrompt: 'Return JSON.',
        userPrompt: 'Fail in the handler.',
        schema: responseSchema,
      }),
      (error: unknown) => {
        assert(error instanceof CodeBuddyAcpRuntimeError);
        assert.match(error.message, /handler-error-task/);
        assert.match(error.message, /FAKE_HANDLER_ERROR/);
        assert.match(error.message, /HANDLER_ERROR_STDERR/);
        assert(error.cause instanceof Error);
        assert(error.events.some((event) => event.type === 'error'
          && event.message.includes('FAKE_HANDLER_ERROR')));
        return true;
      },
    );
  } finally {
    await runtime.dispose();
  }
});

test('turn deadline remains authoritative while closing a failed session', async () => {
  const runtime = createRuntime(['--handler-error-close-hang'], 120);
  try {
    await assert.rejects(generate(runtime, 'handler-close-timeout'), /timed out after 120ms/i);
  } finally {
    await runtime.dispose();
  }
});

test('sanitizes and bounds secrets from stderr and ACP request errors', async () => {
  const secret = 'configured-runtime-secret';
  const runtime = createRuntime(['--handler-secret'], 1_000, { SERVICE_API_TOKEN: secret });
  try {
    await assert.rejects(generate(runtime, `secret-task-${secret}\u001b[31m`), (error: unknown) => {
      assert(error instanceof CodeBuddyAcpRuntimeError);
      const publicDiagnostics = [
        error.message,
        error.cause instanceof Error ? error.cause.message : '',
        ...error.events.map((event) => event.type === 'error' || event.type === 'warning' ? event.message : ''),
      ];
      for (const diagnostic of publicDiagnostics) {
        assert(diagnostic.length <= 2_048);
        assert.doesNotMatch(diagnostic, /configured-runtime-secret|details-key|details-password|cookie-value|\u001b|\u0000/);
      }
      return true;
    });
  } finally {
    await runtime.dispose();
  }
});

test('redacts a secret inherited only from process.env', async () => {
  const name = 'CODEBUDDY_API_TOKEN';
  const inheritedSecret = 'inherited-only-acp-secret-9f71';
  const previous = process.env[name];
  process.env[name] = inheritedSecret;
  const runtime = createRuntime(['--handler-env-secret'], 1_000, {
    FAKE_ACP_EXPECTED_DIGEST: digest(inheritedSecret),
  });
  try {
    await assert.rejects(generate(runtime, 'inherited-secret'), (error: unknown) => {
      assert(error instanceof CodeBuddyAcpRuntimeError);
      assertPublicDiagnosticsExclude(error, inheritedSecret);
      assert.doesNotMatch(error.message, /unexpected CODEBUDDY_API_TOKEN/);
      return true;
    });
  } finally {
    await runtime.dispose();
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  }
});

test('config.env overrides and redacts an inherited secret', async () => {
  const name = 'CODEBUDDY_API_TOKEN';
  const inheritedSecret = 'superseded-inherited-acp-secret';
  const overrideSecret = 'effective-override-acp-secret';
  const previous = process.env[name];
  process.env[name] = inheritedSecret;
  const runtime = createRuntime(['--handler-env-secret'], 1_000, {
    CODEBUDDY_API_TOKEN: overrideSecret,
    FAKE_ACP_EXPECTED_DIGEST: digest(overrideSecret),
  });
  try {
    await assert.rejects(generate(runtime, 'override-secret'), (error: unknown) => {
      assert(error instanceof CodeBuddyAcpRuntimeError);
      assertPublicDiagnosticsExclude(error, inheritedSecret, overrideSecret);
      assert.doesNotMatch(error.message, /unexpected CODEBUDDY_API_TOKEN/);
      return true;
    });
  } finally {
    await runtime.dispose();
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  }
});

test('closes each negotiated ACP session across two structured turns', async (context) => {
  const directory = await createTempDirectory(context);
  const closeCountFile = join(directory, 'close.count');
  const runtime = createRuntime([], 1_000, { FAKE_ACP_CLOSE_COUNT_FILE: closeCountFile });
  try {
    assert.deepEqual((await generate(runtime, 'turn-one')).value, { ok: true });
    assert.deepEqual((await generate(runtime, 'turn-two')).value, { ok: true });
    assert.equal(await readFile(closeCountFile, 'utf8'), '2');
  } finally {
    await runtime.dispose();
  }
});

test('session close failure is audited without masking a successful turn', async () => {
  const runtime = createRuntime(['--close-error']);
  try {
    const result = await generate(runtime, 'close-error');
    assert.deepEqual(result.value, { ok: true });
    assert(result.events.some((event) => event.type === 'warning' && event.message.includes('FAKE_CLOSE_ERROR')));
  } finally {
    await runtime.dispose();
  }
});

test('hung session close is explicitly timed out without masking success', async (context) => {
  const directory = await createTempDirectory(context);
  const pidFile = join(directory, 'fake.pid');
  const runtime = createRuntime(['--close-hang'], 1_000, { FAKE_ACP_PID_FILE: pidFile });
  const startedAt = Date.now();
  try {
    const result = await generate(runtime, 'close-hang');
    assert.deepEqual(result.value, { ok: true });
    assert(Date.now() - startedAt < 500, 'hung close exceeded its RPC bound');
    assert(result.events.some((event) => event.type === 'warning'
      && /session close failed.*fake-session.*timed out after 100ms/i.test(event.message)));
  } finally {
    await runtime.dispose();
  }
  const pid = Number(await readFile(pidFile, 'utf8'));
  await waitForProcessExit(pid);
  assert.equal(isProcessRunning(pid), false);
});

test('event flood is bounded with one warning while preserving permission outcomes', async (context) => {
  const directory = await createTempDirectory(context);
  const pidFile = join(directory, 'fake.pid');
  const maxEventCount = 8;
  const maxEventBytes = 2_048;
  const runtime = createRuntime(['--event-flood'], 1_000, { FAKE_ACP_PID_FILE: pidFile }, {
    maxEventCount,
    maxEventBytes,
  });
  try {
    const result = await generate(runtime, 'event-flood');
    assert.deepEqual(result.value, { ok: true });
    assert(result.events.length <= maxEventCount);
    assert(eventBytes(result.events) <= maxEventBytes);
    assert.equal(result.events.filter((event) => event.type === 'warning'
      && /events truncated/i.test(event.message)).length, 1);
    assert(result.events.some((event) => event.type === 'permission' && event.outcome === 'denied'));
  } finally {
    await runtime.dispose();
  }
  const pid = Number(await readFile(pidFile, 'utf8'));
  await waitForProcessExit(pid);
  assert.equal(isProcessRunning(pid), false);
});

test('oversized permission retains a bounded denied audit event under default limits', async (context) => {
  const directory = await createTempDirectory(context);
  const pidFile = join(directory, 'fake.pid');
  const runtime = createRuntime(['--oversized-permission'], 2_000, { FAKE_ACP_PID_FILE: pidFile });
  try {
    const result = await generate(runtime, 'oversized-permission');
    assert.deepEqual(result.value, { ok: true });
    const permission = result.events.find((event) => event.type === 'permission');
    assert(permission?.type === 'permission');
    assert(permission.action.startsWith('oversized-action-prefix-界'));
    assert(permission.action.endsWith('...[truncated]'));
    assert.equal(permission.outcome, 'denied');
    assert.doesNotMatch(permission.action, /\uFFFD/);
    assert.equal(result.events.filter((event) => event.type === 'warning'
      && /events truncated/i.test(event.message)).length, 1);
    assert(eventBytes(result.events) <= 2_048);
  } finally {
    await runtime.dispose();
  }
  const pid = Number(await readFile(pidFile, 'utf8'));
  await waitForProcessExit(pid);
  assert.equal(isProcessRunning(pid), false);
});

function createRuntime(
  args: string[] = [],
  timeoutMs = 2_000,
  env?: Record<string, string>,
  limits?: {
    maxStructuredOutputBytes?: number;
    maxAcpLineBytes?: number;
    maxEventCount?: number;
    maxEventBytes?: number;
  },
): CodeBuddyAcpRuntime {
  return new CodeBuddyAcpRuntime({
    command: process.execPath,
    args: [fakeAgent, ...args],
    cwd: process.cwd(),
    timeoutMs,
    env,
    ...limits,
  });
}

function generate(runtime: CodeBuddyAcpRuntime, task: string) {
  return runtime.generateStructured({
    task,
    systemPrompt: 'Return JSON.',
    userPrompt: 'Return the result.',
    schema: responseSchema,
  });
}

function assertPublicDiagnosticsExclude(error: CodeBuddyAcpRuntimeError, ...secrets: string[]): void {
  const diagnostics = [
    error.message,
    error.cause instanceof Error ? error.cause.message : '',
    ...error.events.flatMap((event) => event.type === 'error' || event.type === 'warning' ? [event.message] : []),
  ];
  for (const secret of secrets) {
    for (const diagnostic of diagnostics) assert.doesNotMatch(diagnostic, new RegExp(secret));
  }
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function eventBytes(events: readonly unknown[]): number {
  return Buffer.byteLength(JSON.stringify(events), 'utf8');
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

async function waitForFile(path: string): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (Date.now() < deadline) {
    try {
      await access(path);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  throw new Error(`Timed out waiting for ${path}`);
}

function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}
