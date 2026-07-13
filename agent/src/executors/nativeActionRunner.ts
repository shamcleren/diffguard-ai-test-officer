import crypto from 'node:crypto';
import { unlink, writeFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve, win32 } from 'node:path';
import type { CommandSpec as PlannedCommand, TestPlanItem } from '../planners/testPlan.js';
import type { CommandResult, CommandRunner } from '../workspace/commandRunner.js';
import type { WorkspaceRevision } from '../workspace/workspaceManager.js';
import { createDiagnosticSanitizer, type DiagnosticSanitizer } from '../runtime/diagnosticSanitizer.js';
import { ACTION_RESULT_LIMITS } from './actionResult.js';
import type { ActionResult, ActionRun, ProcessEvidence } from './actionResult.js';
import type { ExecutionSandbox, ExecutionSandboxProvider } from './executionSandbox.js';
import type { ActionRunner, ExecutionContext } from './runnerRegistry.js';

export interface IsolationCapabilities {
  sourceWriteIsolation: boolean;
  networkIsolation: boolean;
  secretIsolation: boolean;
}

export interface SandboxedCommandRequest {
  sandbox: ExecutionSandbox;
  command: PlannedCommand;
  env: Record<string, string>;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface SandboxedCommandExecutor {
  readonly capabilities: Readonly<IsolationCapabilities>;
  execute(request: SandboxedCommandRequest): Promise<CommandResult>;
}

export interface TrustedEnvResolver {
  resolve(keys: readonly string[]): Promise<Record<string, string>>;
}

export interface NativeActionRunnerOptions {
  sandboxProvider: ExecutionSandboxProvider;
  executor: SandboxedCommandExecutor;
  envResolver: TrustedEnvResolver;
}

interface RevisionOutcome {
  revision: WorkspaceRevision;
  run: ActionRun;
  process?: ProcessEvidence;
  result?: CommandResult;
  integrityFailed?: boolean;
  environmentFailure?: 'sandbox' | 'execution' | 'timeout' | 'cleanup' | 'integrity';
}

export class NativeActionRunner implements ActionRunner {
  constructor(private readonly options: NativeActionRunnerOptions) {}

  async run(item: TestPlanItem, context: ExecutionContext): Promise<ActionResult> {
    if (item.action.kind !== 'native') throw new Error('NativeActionRunner received a non-native action.');
    if (!hasRequiredCapabilities(this.options.executor.capabilities)) {
      return failure(item, 'not_run', 'environment', 'Required native execution isolation capabilities are unavailable.');
    }

    let env: Record<string, string>;
    try {
      env = await resolveTrustedEnv(this.options.envResolver, item.action.command.envKeys);
    } catch {
      return failure(item, 'not_run', 'environment', 'Approved native execution environment could not be resolved.');
    }

    const revisions: WorkspaceRevision[] = item.comparison === 'base-head' ? ['base', 'head'] : ['head'];
    const outcomes: RevisionOutcome[] = [];
    for (const revision of revisions) {
      outcomes.push(await this.executeRevision(item, context, revision, env));
    }
    return classify(item, outcomes);
  }

  private async executeRevision(
    item: TestPlanItem,
    context: ExecutionContext,
    revision: WorkspaceRevision,
    env: Record<string, string>,
  ): Promise<RevisionOutcome> {
    if (item.action.kind !== 'native') throw new Error('Native action changed during execution.');
    let sandbox: ExecutionSandbox | undefined;
    let result: CommandResult | undefined;
    let integrityFailed = false;
    let environmentFailure: RevisionOutcome['environmentFailure'];
    try {
      sandbox = await this.options.sandboxProvider.create(context.workspace, revision, item.id);
      validateRelativeCwd(sandbox.checkoutDir, item.action.command.cwd);
      result = await this.options.executor.execute({
        sandbox,
        command: item.action.command,
        env,
        timeoutMs: item.timeoutMs,
        ...(context.signal ? { signal: context.signal } : {}),
      });
      if (result.timedOut) environmentFailure = 'timeout';
      const audit = await sandbox.auditIntegrity();
      if (!audit.clean) {
        if (audit.failure === 'environment') environmentFailure = 'integrity';
        else integrityFailed = true;
      }
    } catch {
      environmentFailure = sandbox ? 'execution' : 'sandbox';
    } finally {
      if (sandbox) {
        try {
          await sandbox.cleanup();
        } catch {
          environmentFailure = 'cleanup';
        }
      }
    }

    const expected = item.action.expectedExitCode;
    const status = environmentFailure ? 'not_run' : integrityFailed || !result || result.exitCode !== expected ? 'failed' : 'passed';
    const run: ActionRun = {
      revision,
      status,
      ...(result ? { exitCode: result.exitCode, durationMs: safeDuration(result.durationMs), ...(result.timedOut ? { timedOut: true } : {}) } : { durationMs: 0 }),
    };
    const process = result && sandbox ? processEvidence(revision, item.action.command, sandbox, result, createExecutionSanitizer(env)) : undefined;
    return { revision, run, ...(process ? { process } : {}), ...(result ? { result } : {}), ...(integrityFailed ? { integrityFailed: true } : {}), ...(environmentFailure ? { environmentFailure } : {}) };
  }
}

export interface DockerSandboxedCommandExecutorOptions {
  image: string;
  run: CommandRunner;
  dockerBin?: string;
  name?: () => string;
  user?: string;
  memory?: string;
  cpus?: string;
  pidsLimit?: number;
}

export class DockerSandboxedCommandExecutor implements SandboxedCommandExecutor {
  readonly capabilities = Object.freeze({ sourceWriteIsolation: true, networkIsolation: true, secretIsolation: true });
  private readonly dockerBin: string;

  constructor(private readonly options: DockerSandboxedCommandExecutorOptions) {
    if (!/^[A-Za-z0-9._/:+-]+@sha256:[0-9a-f]{64}$/i.test(options.image)) {
      throw new Error('Native Docker executor requires an image pinned by sha256 digest.');
    }
    this.dockerBin = options.dockerBin ?? 'docker';
  }

  async execute(request: SandboxedCommandRequest): Promise<CommandResult> {
    const relativeCwd = validateRelativeCwd(request.sandbox.checkoutDir, request.command.cwd);
    validateDockerMountSource(request.sandbox.checkoutDir);
    const name = this.options.name?.() ?? `diffguard-${crypto.randomUUID()}`;
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(name)) throw new Error('Docker execution name is invalid.');
    const envFile = resolve(request.sandbox.rootDir, `.env-${crypto.randomUUID()}`);
    const envText = serializeEnv(request.env);
    await writeFile(envFile, envText, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    const mount = `type=bind,src=${request.sandbox.checkoutDir},dst=/workspace,rw`;
    const workdir = relativeCwd === '.' ? '/workspace' : `/workspace/${relativeCwd}`;
    const args = [
      'run', '--name', name,
      '--network', 'none',
      '--read-only',
      '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges',
      '--pids-limit', String(this.options.pidsLimit ?? 256),
      '--memory', this.options.memory ?? '1g',
      '--cpus', this.options.cpus ?? '1',
      '--user', this.options.user ?? '65532:65532',
      '--tmpfs', '/tmp:rw,noexec,nosuid,size=268435456',
      '--mount', mount,
      '--env-file', envFile,
      '--workdir', workdir,
      this.options.image,
      request.command.bin,
      ...request.command.args,
    ];
    let result: CommandResult | undefined;
    let executionFailure: Error | undefined;
    try {
      if (request.signal?.aborted) throw abortError();
      result = await this.options.run({
        bin: this.dockerBin,
        args,
        cwd: request.sandbox.checkoutDir,
        timeoutMs: request.timeoutMs,
        ...(request.signal ? { signal: request.signal } : {}),
      });
    } catch {
      if (request.signal?.aborted) executionFailure = abortError();
      else executionFailure = new Error('Docker execution command failed.');
    }

    const cleanupFailures: Error[] = [];
    try {
      await unlink(envFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') cleanupFailures.push(new Error('Docker environment cleanup failed.'));
    }
    try {
      const cleanup = await this.options.run({
        bin: this.dockerBin,
        args: ['rm', '--force', '--', name],
        cwd: request.sandbox.checkoutDir,
        timeoutMs: Math.max(1, Math.min(request.timeoutMs, 10_000)),
      });
      if (cleanup.exitCode !== 0 || cleanup.timedOut) cleanupFailures.push(new Error('Docker container cleanup failed.'));
    } catch {
      cleanupFailures.push(new Error('Docker container cleanup failed.'));
    }

    // The caller's cancellation remains authoritative even when cleanup also
    // reports a failure; never turn an external abort into a generic cleanup
    // diagnostic or return a successful result after cancellation.
    if (request.signal?.aborted) throw abortError();
    if (cleanupFailures.length > 0) {
      const cleanupFailure = new AggregateError(cleanupFailures, 'Docker container cleanup failed.');
      if (executionFailure || result?.timedOut || (result && result.exitCode !== 0)) {
        throw new AggregateError(
          [executionFailure ?? new Error(result?.timedOut ? 'Docker execution timed out.' : 'Docker execution failed.'), cleanupFailure],
          'Docker execution and cleanup failed.',
        );
      }
      throw cleanupFailure;
    }
    if (executionFailure) throw executionFailure;
    return result as CommandResult;
  }
}

export class UnsupportedSandboxedCommandExecutor implements SandboxedCommandExecutor {
  readonly capabilities = Object.freeze({ sourceWriteIsolation: false, networkIsolation: false, secretIsolation: false });
  async execute(): Promise<CommandResult> {
    throw new Error('No strong native execution sandbox is configured.');
  }
}

function classify(item: TestPlanItem, outcomes: RevisionOutcome[]): ActionResult {
  const baseOutcome = outcomes.find((outcome) => outcome.revision === 'base');
  const headOutcome = outcomes.find((outcome) => outcome.revision === 'head');
  const evidence = { processes: outcomes.flatMap((outcome) => outcome.process ? [outcome.process] : []) };
  const common = {
    id: item.id,
    title: item.title,
    risk: item.risk.level,
    ...(baseOutcome ? { base: baseOutcome.run } : {}),
    ...(headOutcome ? { head: headOutcome.run } : {}),
    evidence,
  };
  const environment = outcomes.find((outcome) => outcome.environmentFailure);
  if (environment) {
    const reason = environment.environmentFailure === 'cleanup'
      ? 'Native execution sandbox cleanup failed.'
      : environment.environmentFailure === 'timeout'
        ? 'Native execution timed out.'
        : 'Native execution environment could not be established.';
    return { ...common, status: environment.environmentFailure === 'cleanup' ? 'failed' : 'not_run', category: 'environment', reason };
  }
  if (outcomes.some((outcome) => outcome.integrityFailed)) {
    return { ...common, status: 'failed', category: 'test', reason: 'Native execution mutated tracked source or repository state.' };
  }
  if (!headOutcome?.result) return { ...common, status: 'not_run', category: 'environment', reason: 'Head execution evidence is unavailable.' };
  if (headOutcome.run.status === 'passed') return { ...common, status: 'passed' };
  if (!baseOutcome?.result) return { ...common, status: 'failed', category: 'test', reason: 'Native command failed on the PR head.' };
  if (baseOutcome.run.status === 'passed') {
    return { ...common, status: 'failed', category: 'test', reason: 'Native command passed on base and failed on the PR head.' };
  }
  if (failureFingerprint(baseOutcome.result) !== failureFingerprint(headOutcome.result)) {
    return { ...common, status: 'failed', category: 'test', reason: 'The PR head introduced a distinct native command failure.' };
  }
  return { ...common, status: 'failed', category: 'baseline', reason: 'The same native command failure exists on base and head.' };
}

function failureFingerprint(result: CommandResult): string {
  return crypto.createHash('sha256').update(`${result.exitCode}\0${result.stdout}\0${result.stderr}`).digest('hex');
}

function processEvidence(
  revision: WorkspaceRevision,
  command: PlannedCommand,
  sandbox: ExecutionSandbox,
  result: CommandResult,
  sanitizer: DiagnosticSanitizer,
): ProcessEvidence {
  return {
    revision,
    bin: command.bin,
    args: [...command.args],
    cwd: validateRelativeCwd(sandbox.checkoutDir, command.cwd),
    exitCode: result.exitCode,
    durationMs: safeDuration(result.durationMs),
    ...(result.timedOut ? { timedOut: true } : {}),
    ...(result.stdout ? { stdout: sanitizer.sanitize(result.stdout) } : {}),
    ...(result.stderr ? { stderr: sanitizer.sanitize(result.stderr) } : {}),
  };
}

function createExecutionSanitizer(env: Record<string, string>): DiagnosticSanitizer {
  const diagnosticEnv = Object.fromEntries(Object.values(env).map((value, index) => [`DYNAMIC_SECRET_${index}`, value]));
  return createDiagnosticSanitizer(diagnosticEnv, ACTION_RESULT_LIMITS.textBytes);
}

function abortError(): Error {
  return new Error('Native Docker execution aborted.');
}

function failure(
  item: TestPlanItem,
  status: ActionResult['status'],
  category: NonNullable<ActionResult['category']>,
  reason: string,
): ActionResult {
  return { id: item.id, title: item.title, risk: item.risk.level, status, category, reason, evidence: {} };
}

function hasRequiredCapabilities(capabilities: Readonly<IsolationCapabilities>): boolean {
  return capabilities.sourceWriteIsolation && capabilities.networkIsolation && capabilities.secretIsolation;
}

async function resolveTrustedEnv(resolver: TrustedEnvResolver, keys: readonly string[]): Promise<Record<string, string>> {
  const uniqueKeys = [...new Set(keys)];
  const resolved = await resolver.resolve(uniqueKeys);
  const result: Record<string, string> = {};
  for (const key of uniqueKeys) {
    if (!Object.hasOwn(resolved, key) || typeof resolved[key] !== 'string') {
      throw new Error('Trusted environment resolver did not return an approved key.');
    }
    if (/[\0\r\n]/.test(resolved[key] as string)) throw new Error('Trusted environment contains an invalid value.');
    result[key] = resolved[key] as string;
  }
  if (Object.keys(resolved).some((key) => !uniqueKeys.includes(key))) {
    throw new Error('Trusted environment resolver returned an unrequested key.');
  }
  return result;
}

function validateRelativeCwd(checkoutDir: string, cwd: string): string {
  if (isAbsolute(cwd) || win32.isAbsolute(cwd) || cwd.includes('\\') || cwd.includes('\0') || cwd.includes('\r') || cwd.includes('\n')) {
    throw new Error('Native command cwd must be a safe relative path.');
  }
  const target = resolve(checkoutDir, cwd || '.');
  const path = relative(checkoutDir, target);
  if (path.startsWith('..') || isAbsolute(path)) throw new Error('Native command cwd escapes the execution sandbox.');
  return path || '.';
}

function serializeEnv(env: Record<string, string>): string {
  return Object.entries(env).sort(([left], [right]) => left.localeCompare(right)).map(([key, value]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key) || /[\0\r\n]/.test(value)) {
      throw new Error('Docker environment contains an invalid key or value.');
    }
    return `${key}=${value}`;
  }).join('\n');
}

function validateDockerMountSource(source: string): void {
  if (!isAbsolute(source) || /[\0\r\n,\\]/.test(source)) {
    throw new Error('Docker bind mount source path is unsafe for Docker mount syntax.');
  }
}

function safeDuration(value: number): number {
  return Number.isFinite(value) && value >= 0 ? value : 0;
}
