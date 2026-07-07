import { access, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { spawn } from 'node:child_process';
import type { CollectedContext } from '../collectors/contextCollector.js';
import type { FailureCategory, RuntimeEvidence, TestMatrixItem } from '../types.js';

export interface CommandResult {
  command: string;
  exitCode: number;
  stdoutTail?: string;
  stderrTail?: string;
  stage?: 'base' | 'head' | 'test' | 'checkout';
}

export interface ExecuteNativeProjectInput {
  item: TestMatrixItem;
  context: CollectedContext;
  runCommand?: (command: string, options: { cwd: string; timeoutMs: number }) => Promise<CommandResult>;
  makeTempDir?: () => Promise<string>;
}

type NativeCommandContext = Pick<CollectedContext, 'changedPaths' | 'diffText'> & {
  source?: CollectedContext['source'];
};

type NativeWorkdirContext = NativeCommandContext & Pick<CollectedContext, 'rawInput'>;

export async function executeNativeProjectMatrixItem(input: ExecuteNativeProjectInput): Promise<TestMatrixItem> {
  if (!input.item.layers.includes('static')) return input.item;

  const pr = parseGitHubPullRequestUrl(input.context.rawInput.prUrl ?? input.context.source?.url);
  if (!pr) {
    return withFailure(input.item, 'test', '当前 static 矩阵项缺少 GitHub PR URL，无法 checkout 目标项目。', {
      command: 'git checkout pull request',
      exitCode: -1,
      stderrTail: 'missing pr url',
    });
  }

  const runCommand = input.runCommand ?? runShellCommand;
  const makeTempDir = input.makeTempDir ?? (() => mkdtemp(join(tmpdir(), 'diffguard-pr-')));
  const timeoutMs = readTimeoutMs();
  const root = await makeTempDir();
  const repoDir = join(root, 'repo');

  const cloneResult = await runCommandWithRetry(`git clone --depth 1 https://github.com/${pr.owner}/${pr.repo}.git repo`, root, timeoutMs, runCommand);
  if (cloneResult.exitCode !== 0) {
    return withFailure(input.item, 'environment', '目标仓库 clone 失败，无法执行项目原生验证。', withStage('checkout', cloneResult));
  }

  const testWorkdir = await resolveNativeTestWorkdir(repoDir, input.context);
  const relativeWorkdir = relative(repoDir, testWorkdir) || '.';
  const nativeTestCommand = selectNativeTestCommand(input.context, relativeWorkdir === '.' ? undefined : relativeWorkdir);

  if (hasComparableBase(input.context)) {
    const baseCheckout = await checkoutBaseRef({ context: input.context, repoDir, runCommand, timeoutMs });
    if (!baseCheckout || baseCheckout.exitCode !== 0) {
      return withFailure(input.item, 'environment', 'PR base checkout 失败，无法建立可归因的测试基线。', withStage('checkout', baseCheckout ?? missingCommandResult('git checkout base')));
    }

    const baseCommand = buildIsolatedTestCommand(nativeTestCommand, repoDir, relativeWorkdir);
    const baseResult = withStage('base', await runCommand(baseCommand, { cwd: testWorkdir, timeoutMs }));
    await runCommand('git clean -fdx', { cwd: repoDir, timeoutMs });

    const headCheckout = await checkoutHeadRef({ pr, context: input.context, repoDir, runCommand, timeoutMs });
    if (!headCheckout || headCheckout.exitCode !== 0) {
      return withFailure(input.item, 'environment', 'PR head checkout 失败，无法执行目标变更验证。', withStage('checkout', headCheckout ?? missingCommandResult('git checkout head')));
    }

    const headCommand = buildIsolatedTestCommand(nativeTestCommand, repoDir, relativeWorkdir);
    const headResult = withStage('head', await runCommand(headCommand, { cwd: testWorkdir, timeoutMs }));
    const runtimeEvidence = appendComparisonEvidence(input.item.runtimeEvidence, baseResult, headResult);

    if (headResult.exitCode === 0) {
      return { ...input.item, status: 'passed', runtimeEvidence };
    }

    if (baseResult.exitCode !== 0) {
      return {
        ...input.item,
        status: 'failed',
        failureCategory: 'baseline',
        failureReason: `项目原生验证在基线 base 和 PR head 上均失败，不能将失败归因到当前 PR：${nativeTestCommand}。`,
        fixSuggestion: '先修复目标仓库基线或收窄验证命令；DiffGuard 只能在 base 通过、head 失败时给出 PR 阻断结论。',
        runtimeEvidence,
      };
    }

    return {
      ...input.item,
      status: 'failed',
      failureCategory: 'test',
      failureReason: `PR head 项目原生验证失败，且 base 通过：${nativeTestCommand} 退出码 ${headResult.exitCode}。`,
      fixSuggestion: '查看 evidence-bundle.json 中 head 阶段的 process stdout/stderr，修复目标 PR 的原生测试失败后重跑 DiffGuard。',
      runtimeEvidence,
    };
  }

  const headCheckout = await checkoutHeadRef({ pr, context: input.context, repoDir, runCommand, timeoutMs });
  if (!headCheckout || headCheckout.exitCode !== 0) {
    const checkoutFailure = headCheckout ?? missingCommandResult('git checkout pull request');
    return withFailure(input.item, 'environment', `PR checkout 失败：${checkoutFailure.command}`, withStage('checkout', checkoutFailure));
  }

  const testCommand = buildIsolatedTestCommand(nativeTestCommand, repoDir, relativeWorkdir);
  const result = withStage('test', await runCommand(testCommand, { cwd: testWorkdir, timeoutMs }));
  const runtimeEvidence = appendProcessEvidence(input.item.runtimeEvidence, result);

  if (result.exitCode === 0) {
    return { ...input.item, status: 'passed', runtimeEvidence };
  }

  return {
    ...input.item,
    status: 'failed',
    failureCategory: 'test',
    failureReason: `项目原生测试失败：${nativeTestCommand} 退出码 ${result.exitCode}。`,
    fixSuggestion: '查看 evidence-bundle.json 中的 process stdout/stderr，修复目标 PR 的原生测试失败后重跑 DiffGuard。',
    runtimeEvidence,
  };
}

export async function resolveNativeTestWorkdir(repoDir: string, context: NativeWorkdirContext): Promise<string> {
  if (!isGoContext(context)) return repoDir;

  for (const changedPath of context.changedPaths.filter((path) => path.endsWith('.go'))) {
    let current = dirname(changedPath);
    while (current && current !== '.') {
      const candidate = join(repoDir, current, 'go.mod');
      if (await exists(candidate)) return join(repoDir, current);
      const next = dirname(current);
      if (next === current) break;
      current = next;
    }
  }

  return repoDir;
}

export function buildIsolatedTestCommand(nativeCommand: string, repoDir: string, relativeWorkdir = '.'): string {
  if (process.env.DIFFGUARD_NATIVE_EXECUTION === 'host') return nativeCommand;
  if (nativeCommand.startsWith('go test ') || /\bgo\s+test\b/.test(nativeCommand)) {
    const image = process.env.DIFFGUARD_GO_IMAGE ?? 'golang:1.23';
    const containerCommand = nativeCommand.startsWith('go test ')
      ? nativeCommand.replace(/^go\b/, '/usr/local/go/bin/go')
      : nativeCommand;
    return [
      'docker run --rm',
      '--network bridge',
      '--env HOME=/tmp',
      '--env PATH=/usr/local/go/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      '--env GOCACHE=/tmp/go-cache',
      '--env GOMODCACHE=/tmp/go-mod',
      '--env GOPROXY=https://proxy.golang.org,direct',
      `--volume ${shellArg(`${repoDir}:/work`)}`,
      `--workdir ${shellArg(relativeWorkdir === '.' ? '/work' : `/work/${relativeWorkdir}`)}`,
      image,
      'bash -c',
      shellArg(containerCommand),
    ].join(' ');
  }

  return nativeCommand;
}

async function checkoutBaseRef(input: {
  context: Pick<CollectedContext, 'source'>;
  repoDir: string;
  runCommand: ExecuteNativeProjectInput['runCommand'] extends infer T ? NonNullable<T> : never;
  timeoutMs: number;
}): Promise<CommandResult | undefined> {
  const source = input.context.source;
  if (source?.type !== 'github-pr') return undefined;

  const commands = source.baseSha
    ? [`git fetch --depth 1 origin ${shellArg(source.baseSha)}`, `git checkout ${shellArg(source.baseSha)}`]
    : source.baseRef
      ? [`git fetch --depth 1 origin ${shellArg(source.baseRef)}`, 'git checkout FETCH_HEAD']
      : [];

  return runSequential(commands, input.repoDir, input.timeoutMs, input.runCommand);
}

async function checkoutHeadRef(input: {
  pr: { number: number };
  context: Pick<CollectedContext, 'source'>;
  repoDir: string;
  runCommand: ExecuteNativeProjectInput['runCommand'] extends infer T ? NonNullable<T> : never;
  timeoutMs: number;
}): Promise<CommandResult | undefined> {
  const source = input.context.source;
  const commands = source?.type === 'github-pr' && source.headSha
    ? [`git fetch --depth 1 origin pull/${input.pr.number}/head`, `git checkout ${shellArg(source.headSha)}`]
    : [`git fetch origin pull/${input.pr.number}/head:diffguard-pr-${input.pr.number}`, `git checkout diffguard-pr-${input.pr.number}`];

  return runSequential(commands, input.repoDir, input.timeoutMs, input.runCommand);
}

async function runSequential(
  commands: string[],
  cwd: string,
  timeoutMs: number,
  runCommand: NonNullable<ExecuteNativeProjectInput['runCommand']>,
): Promise<CommandResult | undefined> {
  let last: CommandResult | undefined;
  for (const command of commands) {
    last = await runCommandWithRetry(command, cwd, timeoutMs, runCommand);
    if (last.exitCode !== 0) return last;
  }
  return last;
}

async function runCommandWithRetry(
  command: string,
  cwd: string,
  timeoutMs: number,
  runCommand: NonNullable<ExecuteNativeProjectInput['runCommand']>,
): Promise<CommandResult> {
  let result = await runCommand(command, { cwd, timeoutMs });
  for (let attempt = 1; attempt < 3 && isRetryableGitNetworkFailure(result); attempt += 1) {
    result = await runCommand(command, { cwd, timeoutMs });
  }
  return result;
}

function isRetryableGitNetworkFailure(result: CommandResult): boolean {
  if (result.exitCode === 0) return false;
  if (!/^git (clone|fetch)\b/.test(result.command)) return false;

  const output = `${result.stderrTail ?? ''}\n${result.stdoutTail ?? ''}`;
  return /(tlsv1 alert protocol version|LibreSSL|SSL routines|connection reset|connection refused|timed? out|early EOF|RPC failed|Could not resolve host|Failed to connect|HTTP\/2 stream)/i.test(output);
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export function selectNativeTestCommand(context: NativeCommandContext, moduleRoot?: string): string {
  const explicit = process.env.DIFFGUARD_NATIVE_TEST_COMMAND;
  if (explicit) return explicit;

  const text = `${context.changedPaths.join('\n')}\n${context.diffText}`;
  if (/\.go\b|go\.mod\b/.test(text)) {
    const packages = selectChangedGoPackages(context.changedPaths, moduleRoot);
    return packages.length > 0 ? `go test ${packages.join(' ')}` : 'go test ./...';
  }
  if (/package\.json\b|\.tsx?\b/.test(text)) return 'npm test';
  if (/pyproject\.toml\b|requirements\.txt\b|\.py\b/.test(text)) return 'pytest';
  return 'make test';
}

function isGoContext(context: Pick<CollectedContext, 'changedPaths' | 'diffText'>): boolean {
  const text = `${context.changedPaths.join('\n')}\n${context.diffText}`;
  return /\.go\b|go\.mod\b/.test(text);
}

function selectChangedGoPackages(changedPaths: string[], moduleRoot?: string): string[] {
  const packages: string[] = [];
  const seen = new Set<string>();
  for (const changedPath of changedPaths) {
    if (!changedPath.endsWith('.go')) continue;

    const packageDir = normalizeGoPackageDir(dirname(changedPath), moduleRoot);
    const packagePath = packageDir === '.' ? '.' : `./${packageDir}`;
    if (seen.has(packagePath)) continue;
    seen.add(packagePath);
    packages.push(packagePath);
  }
  return packages;
}

function normalizeGoPackageDir(packageDir: string, moduleRoot?: string): string {
  const normalizedModuleRoot = moduleRoot?.replace(/\/+$/, '');
  if (normalizedModuleRoot && (packageDir === normalizedModuleRoot || packageDir.startsWith(`${normalizedModuleRoot}/`))) {
    return packageDir.slice(normalizedModuleRoot.length).replace(/^\/+/, '') || '.';
  }

  const tasksIndex = packageDir.indexOf('/tasks/');
  if (tasksIndex >= 0) return packageDir.slice(tasksIndex + 1);
  if (packageDir.endsWith('/tasks')) return 'tasks';
  return packageDir || '.';
}

function hasComparableBase(context: Pick<CollectedContext, 'source'>): boolean {
  return context.source?.type === 'github-pr' && Boolean(context.source.baseSha || context.source.baseRef);
}

function parseGitHubPullRequestUrl(value: string | undefined): { owner: string; repo: string; number: number } | undefined {
  if (!value) return undefined;
  const parsed = new URL(value);
  if (parsed.hostname !== 'github.com') return undefined;

  const [owner, repo, segment, maybeNumber] = parsed.pathname.split('/').filter(Boolean);
  if (!owner || !repo || segment !== 'pull' || !maybeNumber) return undefined;

  const number = Number.parseInt(maybeNumber, 10);
  return Number.isFinite(number) && number > 0 ? { owner, repo, number } : undefined;
}

function runShellCommand(command: string, options: { cwd: string; timeoutMs: number }): Promise<CommandResult> {
  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd: options.cwd,
      shell: true,
      env: process.env,
    });
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
    }, options.timeoutMs);
    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ command, exitCode: 1, stderrTail: error.message });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({
        command,
        exitCode: code ?? 1,
        stdoutTail: tail(stdout),
        stderrTail: signal ? tail(`${stderr}\nterminated by ${signal}`) : tail(stderr),
      });
    });
  });
}

function withFailure(item: TestMatrixItem, category: FailureCategory, reason: string, process: CommandResult): TestMatrixItem {
  return {
    ...item,
    status: 'failed',
    failureCategory: category,
    failureReason: reason,
    runtimeEvidence: appendProcessEvidence(item.runtimeEvidence, process),
  };
}

function appendProcessEvidence(evidence: RuntimeEvidence | undefined, process: CommandResult): RuntimeEvidence {
  return {
    ...evidence,
    process,
  };
}

function appendComparisonEvidence(evidence: RuntimeEvidence | undefined, base: CommandResult, head: CommandResult): RuntimeEvidence {
  return {
    ...evidence,
    process: head,
    processes: [...(evidence?.processes ?? []), base, head],
  };
}

function withStage(stage: CommandResult['stage'], result: CommandResult): CommandResult {
  return { ...result, stage };
}

function missingCommandResult(command: string): CommandResult {
  return {
    command,
    exitCode: 1,
    stderrTail: 'checkout command was not produced',
  };
}

function readTimeoutMs(): number {
  const value = Number.parseInt(process.env.DIFFGUARD_NATIVE_TEST_TIMEOUT_MS ?? '', 10);
  return Number.isFinite(value) && value > 0 ? value : 10 * 60_000;
}

function tail(value: string, max = 8000): string {
  return value.length > max ? value.slice(value.length - max) : value;
}

function shellArg(value: string): string {
  if (/^[A-Za-z0-9_./:=+-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, "'\\''")}'`;
}
