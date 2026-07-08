import { access, mkdtemp, readFile } from 'node:fs/promises';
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
  runCommand?: (command: string, options: { cwd: string; timeoutMs: number; env?: Record<string, string> }) => Promise<CommandResult>;
  makeTempDir?: () => Promise<string>;
}

export interface ExecuteNativeProjectBatchInput {
  items: TestMatrixItem[];
  context: CollectedContext;
  runCommand?: ExecuteNativeProjectInput['runCommand'];
  makeTempDir?: ExecuteNativeProjectInput['makeTempDir'];
}

type NativeCommandContext = Pick<CollectedContext, 'changedPaths' | 'diffText'> & {
  source?: CollectedContext['source'];
};

type NativeWorkdirContext = NativeCommandContext & Pick<CollectedContext, 'rawInput'>;

type NativeCheckoutSource = {
  kind: 'github' | 'git';
  cloneUrl: string;
  prNumber?: number;
  baseRef?: string;
  baseSha?: string;
  headRef?: string;
  headSha?: string;
};

interface NativeRuntime {
  env?: Record<string, string>;
  cleanupCommands: string[];
}

export async function executeNativeProjectMatrixItems(input: ExecuteNativeProjectBatchInput): Promise<TestMatrixItem[]> {
  const groups = new Map<string, TestMatrixItem[]>();
  for (const item of input.items) {
    const key = nativeExecutionKey(item);
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }

  const results = new Map<string, TestMatrixItem>();
  for (const items of groups.values()) {
    const [first, ...rest] = items;
    if (!first) continue;
    const executed = await executeNativeProjectMatrixItem({
      item: first,
      context: input.context,
      runCommand: input.runCommand,
      makeTempDir: input.makeTempDir,
    });
    results.set(first.id, executed);
    for (const item of rest) {
      results.set(item.id, reuseNativeExecutionResult(item, executed));
    }
  }

  return input.items.map((item) => results.get(item.id) ?? item);
}

export async function executeNativeProjectMatrixItem(input: ExecuteNativeProjectInput): Promise<TestMatrixItem> {
  if (!input.item.layers.includes('static')) return input.item;

  const checkoutSource = resolveCheckoutSource(input.context);
  if (!checkoutSource) {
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

  const cloneResult = await runCommandWithRetry(buildCloneCommand(checkoutSource), root, timeoutMs, runCommand);
  if (cloneResult.exitCode !== 0) {
    return withFailure(input.item, 'environment', '目标仓库 clone 失败，无法执行项目原生验证。', withStage('checkout', cloneResult));
  }

  const itemWorkdir = normalizeRelativePath(input.item.workdir);
  if (!itemWorkdir && checkoutSource.kind === 'git') {
    const headCheckoutForDetection = await checkoutHeadRef({ source: checkoutSource, repoDir, runCommand, timeoutMs });
    if (!headCheckoutForDetection || headCheckoutForDetection.exitCode !== 0) {
      return withFailure(input.item, 'environment', 'PR head checkout 失败，无法探测目标项目结构。', withStage('checkout', headCheckoutForDetection ?? missingCommandResult('git checkout head')));
    }
  }

  const testWorkdir = itemWorkdir ? join(repoDir, itemWorkdir) : await resolveNativeTestWorkdir(repoDir, input.context);
  const relativeWorkdir = relative(repoDir, testWorkdir) || '.';
  const nativeTestCommand = selectNativeTestCommand(input.context, relativeWorkdir === '.' ? undefined : relativeWorkdir, input.item);
  const nativeRuntime = await resolveNativeRuntime({
    itemEnv: input.item.env,
    testWorkdir,
    runCommand,
    timeoutMs,
  });
  const nativeEnv = nativeRuntime.env;
  const finish = async (item: TestMatrixItem): Promise<TestMatrixItem> => {
    await cleanupNativeRuntime(nativeRuntime, { cwd: testWorkdir, timeoutMs, runCommand });
    return item;
  };

  if (hasComparableBase(input.context)) {
    const baseCheckout = await checkoutBaseRef({ source: checkoutSource, repoDir, runCommand, timeoutMs });
    if (!baseCheckout || baseCheckout.exitCode !== 0) {
      return finish(withFailure(input.item, 'environment', 'PR base checkout 失败，无法建立可归因的测试基线。', withStage('checkout', baseCheckout ?? missingCommandResult('git checkout base'))));
    }

    const baseCommand = buildIsolatedTestCommand(nativeTestCommand, repoDir, relativeWorkdir, nativeEnv);
    const baseResult = withStage('base', await runCommand(baseCommand, { cwd: testWorkdir, timeoutMs, env: nativeEnv }));
    await runCommand('git clean -fdx', { cwd: repoDir, timeoutMs });

    const headCheckout = await checkoutHeadRef({ source: checkoutSource, repoDir, runCommand, timeoutMs });
    if (!headCheckout || headCheckout.exitCode !== 0) {
      return finish(withFailure(input.item, 'environment', 'PR head checkout 失败，无法执行目标变更验证。', withStage('checkout', headCheckout ?? missingCommandResult('git checkout head'))));
    }

    const headCommand = buildIsolatedTestCommand(nativeTestCommand, repoDir, relativeWorkdir, nativeEnv);
    const headResult = withStage('head', await runCommand(headCommand, { cwd: testWorkdir, timeoutMs, env: nativeEnv }));
    const runtimeEvidence = appendComparisonEvidence(input.item.runtimeEvidence, baseResult, headResult);

    if (headResult.exitCode === 0) {
      return finish({ ...input.item, status: 'passed', runtimeEvidence });
    }

    if (baseResult.exitCode !== 0) {
      return finish({
        ...input.item,
        status: 'failed',
        failureCategory: 'baseline',
        failureReason: `项目原生验证在基线 base 和 PR head 上均失败，不能将失败归因到当前 PR：${nativeTestCommand}。`,
        fixSuggestion: '先修复目标仓库基线或收窄验证命令；DiffGuard 只能在 base 通过、head 失败时给出 PR 阻断结论。',
        runtimeEvidence,
      });
    }

    return finish({
      ...input.item,
      status: 'failed',
      failureCategory: 'test',
      failureReason: `PR head 项目原生验证失败，且 base 通过：${nativeTestCommand} 退出码 ${headResult.exitCode}。`,
      fixSuggestion: '查看 evidence-bundle.json 中 head 阶段的 process stdout/stderr，修复目标 PR 的原生测试失败后重跑 DiffGuard。',
      runtimeEvidence,
    });
  }

  const headCheckout = await checkoutHeadRef({ source: checkoutSource, repoDir, runCommand, timeoutMs });
  if (!headCheckout || headCheckout.exitCode !== 0) {
    const checkoutFailure = headCheckout ?? missingCommandResult('git checkout pull request');
    return finish(withFailure(input.item, 'environment', `PR checkout 失败：${checkoutFailure.command}`, withStage('checkout', checkoutFailure)));
  }

  const testCommand = buildIsolatedTestCommand(nativeTestCommand, repoDir, relativeWorkdir, nativeEnv);
  const result = withStage('test', await runCommand(testCommand, { cwd: testWorkdir, timeoutMs, env: nativeEnv }));
  const runtimeEvidence = appendProcessEvidence(input.item.runtimeEvidence, result);

  if (result.exitCode === 0) {
    return finish({ ...input.item, status: 'passed', runtimeEvidence });
  }

  return finish({
    ...input.item,
    status: 'failed',
    failureCategory: 'test',
    failureReason: `项目原生测试失败：${nativeTestCommand} 退出码 ${result.exitCode}。`,
    fixSuggestion: '查看 evidence-bundle.json 中的 process stdout/stderr，修复目标 PR 的原生测试失败后重跑 DiffGuard。',
    runtimeEvidence,
  });
}

function nativeExecutionKey(item: TestMatrixItem): string {
  return JSON.stringify({
    commands: item.commands ?? [],
    workdir: item.workdir ?? '',
    env: item.env ?? {},
  });
}

function reuseNativeExecutionResult(item: TestMatrixItem, executed: TestMatrixItem): TestMatrixItem {
  return {
    ...item,
    status: executed.status,
    failureCategory: executed.failureCategory,
    failureReason: executed.failureReason,
    fixSuggestion: executed.fixSuggestion,
    runtimeEvidence: executed.runtimeEvidence,
  };
}

export async function resolveNativeTestWorkdir(repoDir: string, context: NativeWorkdirContext): Promise<string> {
  if (isGoContext(context)) {
    const moduleRoot = await findNearestProjectRoot(repoDir, context.changedPaths.filter((path) => path.endsWith('.go')), ['go.mod']);
    return moduleRoot ?? repoDir;
  }

  if (isPythonContext(context)) {
    const moduleRoot = await findNearestProjectRoot(
      repoDir,
      context.changedPaths.filter((path) => path.endsWith('.py')),
      ['pyproject.toml', 'uv.lock', 'requirements.txt', 'pytest.ini'],
    );
    return moduleRoot ?? repoDir;
  }

  return repoDir;
}

async function findNearestProjectRoot(repoDir: string, changedPaths: string[], markers: string[]): Promise<string | undefined> {
  for (const changedPath of changedPaths) {
    let current = dirname(changedPath);
    while (current && current !== '.') {
      for (const marker of markers) {
        const candidate = join(repoDir, current, marker);
        if (await exists(candidate)) return join(repoDir, current);
      }
      const next = dirname(current);
      if (next === current) break;
      current = next;
    }
  }
  return undefined;
}

async function resolveNativeRuntime(input: {
  itemEnv?: Record<string, string>;
  testWorkdir: string;
  runCommand: NonNullable<ExecuteNativeProjectInput['runCommand']>;
  timeoutMs: number;
}): Promise<NativeRuntime> {
  const databaseRuntime = await inferDatabaseRuntime(input);
  const env = {
    ...(databaseRuntime.env ?? {}),
    ...(input.itemEnv ?? {}),
  };
  return {
    env: Object.keys(env).length > 0 ? env : undefined,
    cleanupCommands: databaseRuntime.cleanupCommands,
  };
}

async function inferDatabaseRuntime(input: {
  itemEnv?: Record<string, string>;
  testWorkdir: string;
  runCommand: NonNullable<ExecuteNativeProjectInput['runCommand']>;
  timeoutMs: number;
}): Promise<NativeRuntime> {
  if (input.itemEnv?.MYSQL_HOST || !(await usesMysql(input.testWorkdir))) return { cleanupCommands: [] };

  const explicit = explicitMysqlEnv();
  if (explicit.MYSQL_HOST) return { env: explicit, cleanupCommands: [] };

  return await provisionIsolatedMysqlRuntime(input) ?? {
    env: await discoverDockerMysqlEnv(input),
    cleanupCommands: [],
  };
}

async function usesMysql(testWorkdir: string): Promise<boolean> {
  const candidates = [
    join(testWorkdir, 'settings.py'),
    join(testWorkdir, 'config/dev.py'),
    join(testWorkdir, 'pyproject.toml'),
  ];
  for (const candidate of candidates) {
    try {
      const content = await readFile(candidate, 'utf-8');
      if (/MYSQL_HOST|django\.db\.backends\.mysql|pymysql/i.test(content)) return true;
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') continue;
      throw error;
    }
  }
  return false;
}

function explicitMysqlEnv(): Record<string, string> {
  return pickDefined({
    MYSQL_HOST: process.env.DIFFGUARD_TEST_MYSQL_HOST ?? process.env.MYSQL_HOST,
    MYSQL_PORT: process.env.DIFFGUARD_TEST_MYSQL_PORT ?? process.env.MYSQL_PORT,
    MYSQL_USER: process.env.DIFFGUARD_TEST_MYSQL_USER ?? process.env.MYSQL_USER,
    MYSQL_PASSWORD: process.env.DIFFGUARD_TEST_MYSQL_PASSWORD ?? process.env.MYSQL_PASSWORD,
    MYSQL_NAME: process.env.DIFFGUARD_TEST_MYSQL_NAME ?? process.env.MYSQL_NAME,
  });
}

async function provisionIsolatedMysqlRuntime(input: {
  testWorkdir: string;
  runCommand: NonNullable<ExecuteNativeProjectInput['runCommand']>;
  timeoutMs: number;
}): Promise<NativeRuntime | undefined> {
  const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const name = `diffguard-mysql-${process.pid}-${suffix}`;
  const password = `diffguard${Math.random().toString(36).slice(2, 10)}`;
  const database = process.env.DIFFGUARD_TEST_MYSQL_NAME ?? 'diffguard';
  const image = process.env.DIFFGUARD_MYSQL_IMAGE ?? 'mysql:8.0';
  const start = await input.runCommand([
    'docker run --rm -d',
    `--name ${shellArg(name)}`,
    `-e ${shellArg(`MYSQL_ROOT_PASSWORD=${password}`)}`,
    `-e ${shellArg(`MYSQL_DATABASE=${database}`)}`,
    '-p 127.0.0.1::3306',
    '--tmpfs /var/lib/mysql:rw,nosuid,nodev,size=512m',
    image,
    '--character-set-server=utf8mb4',
    '--collation-server=utf8mb4_general_ci',
  ].join(' '), {
    cwd: input.testWorkdir,
    timeoutMs: input.timeoutMs,
  });
  if (start.exitCode !== 0) return undefined;

  const runtime: NativeRuntime = {
    cleanupCommands: [`docker stop ${shellArg(name)}`],
  };
  const inspect = await input.runCommand(`docker inspect ${shellArg(name)} --format '{{json .NetworkSettings.Ports}}'`, {
    cwd: input.testWorkdir,
    timeoutMs: input.timeoutMs,
  });
  const hostPort = inspect.exitCode === 0 ? parseDockerPortBindings(inspect.stdoutTail ?? '') : undefined;
  if (!hostPort) {
    await cleanupNativeRuntime(runtime, { cwd: input.testWorkdir, timeoutMs: input.timeoutMs, runCommand: input.runCommand });
    return undefined;
  }

  const waitCommand = `sh -c ${shellArg(`for i in $(seq 1 60); do docker exec ${name} mysqladmin ping -h 127.0.0.1 -uroot -p${password} --silent && exit 0; sleep 1; done; exit 1`)}`;
  const ready = await input.runCommand(waitCommand, {
    cwd: input.testWorkdir,
    timeoutMs: input.timeoutMs,
  });
  if (ready.exitCode !== 0) {
    await cleanupNativeRuntime(runtime, { cwd: input.testWorkdir, timeoutMs: input.timeoutMs, runCommand: input.runCommand });
    return undefined;
  }

  return {
    env: {
      MYSQL_HOST: 'host.docker.internal',
      MYSQL_PORT: hostPort,
      MYSQL_USER: 'root',
      MYSQL_PASSWORD: password,
      MYSQL_NAME: database,
    },
    cleanupCommands: runtime.cleanupCommands,
  };
}

async function cleanupNativeRuntime(
  runtime: NativeRuntime,
  input: { cwd: string; timeoutMs: number; runCommand: NonNullable<ExecuteNativeProjectInput['runCommand']> },
): Promise<void> {
  for (const command of [...runtime.cleanupCommands].reverse()) {
    await input.runCommand(command, { cwd: input.cwd, timeoutMs: input.timeoutMs });
  }
}

async function discoverDockerMysqlEnv(input: {
  testWorkdir: string;
  runCommand: NonNullable<ExecuteNativeProjectInput['runCommand']>;
  timeoutMs: number;
}): Promise<Record<string, string>> {
  const ps = await input.runCommand("docker ps --format '{{.Names}}\t{{.Ports}}'", {
    cwd: input.testWorkdir,
    timeoutMs: input.timeoutMs,
  });
  if (ps.exitCode !== 0) return {};

  const mysqlContainer = parseMysqlContainer(ps.stdoutTail ?? '');
  if (!mysqlContainer) return {};

  const inspect = await input.runCommand(`docker inspect ${shellArg(mysqlContainer.name)} --format '{{json .Config.Env}} {{json .NetworkSettings.Ports}}'`, {
    cwd: input.testWorkdir,
    timeoutMs: input.timeoutMs,
  });
  if (inspect.exitCode !== 0) return {};

  const metadata = parseDockerMysqlInspect(inspect.stdoutTail ?? '');
  return pickDefined({
    MYSQL_HOST: 'host.docker.internal',
    MYSQL_PORT: metadata.hostPort ?? mysqlContainer.hostPort,
    MYSQL_USER: 'root',
    MYSQL_PASSWORD: metadata.env.MYSQL_ROOT_PASSWORD ?? metadata.env.MYSQL_PASSWORD,
    MYSQL_NAME: metadata.env.MYSQL_DATABASE,
  });
}

function parseMysqlContainer(output: string): { name: string; hostPort: string } | undefined {
  for (const line of output.split(/\r?\n/)) {
    const [name, ports = ''] = line.split('\t');
    if (!name || !/mysql/i.test(name)) continue;
    const hostPort = ports.match(/(?:0\.0\.0\.0|\[::\]):(\d+)->3306\/tcp/)?.[1];
    if (hostPort) return { name, hostPort };
  }
  return undefined;
}

function parseDockerPortBindings(output: string): string | undefined {
  const ports = JSON.parse(output || '{}') as Record<string, Array<{ HostPort?: string }> | null>;
  return ports['3306/tcp']?.find((binding) => binding.HostPort)?.HostPort;
}

function parseDockerMysqlInspect(output: string): { env: Record<string, string>; hostPort?: string } {
  const match = output.trim().match(/^(\[.*\])\s+(\{.*\})$/s);
  if (!match) return { env: {} };

  const envEntries = JSON.parse(match[1] ?? '[]') as string[];
  const ports = JSON.parse(match[2] ?? '{}') as Record<string, Array<{ HostPort?: string }> | null>;
  const env: Record<string, string> = {};
  for (const entry of envEntries) {
    const separator = entry.indexOf('=');
    if (separator <= 0) continue;
    env[entry.slice(0, separator)] = entry.slice(separator + 1);
  }

  return {
    env,
    hostPort: ports['3306/tcp']?.find((binding) => binding.HostPort)?.HostPort,
  };
}

function pickDefined(values: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(Object.entries(values).filter((entry): entry is [string, string] => Boolean(entry[1])));
}

export function buildIsolatedTestCommand(nativeCommand: string, repoDir: string, relativeWorkdir = '.', env?: Record<string, string>): string {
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
      ...formatDockerEnvArgs(env),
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
  if (isPythonCommand(nativeCommand)) {
    const image = process.env.DIFFGUARD_PYTHON_IMAGE ?? 'ghcr.io/astral-sh/uv:python3.11-bookworm';
    return buildDockerCommand({
      image,
      repoDir,
      relativeWorkdir,
      command: normalizePythonCommand(nativeCommand),
      env,
    });
  }
  if (isNodeCommand(nativeCommand)) {
    const image = process.env.DIFFGUARD_NODE_IMAGE ?? 'node:22-bookworm';
    return buildDockerCommand({
      image,
      repoDir,
      relativeWorkdir,
      command: nativeCommand,
      env,
    });
  }

  return nativeCommand;
}

async function checkoutBaseRef(input: {
  source: NativeCheckoutSource;
  repoDir: string;
  runCommand: ExecuteNativeProjectInput['runCommand'] extends infer T ? NonNullable<T> : never;
  timeoutMs: number;
}): Promise<CommandResult | undefined> {
  const source = input.source;
  if (!source.baseSha && !source.baseRef) return undefined;
  const fetchTarget = source.kind === 'git' ? source.baseRef ?? source.baseSha : source.baseSha ?? source.baseRef;

  const commands = [
    `git fetch --depth 1 origin ${shellArg(fetchTarget ?? '')}`,
    source.baseSha ? `git checkout ${shellArg(source.baseSha)}` : 'git checkout FETCH_HEAD',
  ];

  return runSequential(commands, input.repoDir, input.timeoutMs, input.runCommand);
}

async function checkoutHeadRef(input: {
  source: NativeCheckoutSource;
  repoDir: string;
  runCommand: ExecuteNativeProjectInput['runCommand'] extends infer T ? NonNullable<T> : never;
  timeoutMs: number;
}): Promise<CommandResult | undefined> {
  const source = input.source;
  const commands = source.kind === 'github'
    ? source.headSha
      ? [`git fetch --depth 1 origin pull/${source.prNumber}/head`, `git checkout ${shellArg(source.headSha)}`]
      : [`git fetch origin pull/${source.prNumber}/head:diffguard-pr-${source.prNumber}`, `git checkout diffguard-pr-${source.prNumber}`]
    : [
        `git fetch --depth 1 origin ${shellArg(source.headRef ?? source.headSha ?? '')}`,
        source.headSha ? `git checkout ${shellArg(source.headSha)}` : 'git checkout FETCH_HEAD',
      ];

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

export function selectNativeTestCommand(context: NativeCommandContext, moduleRoot?: string, item?: Pick<TestMatrixItem, 'commands'>): string {
  if (item?.commands?.length) return item.commands.join(' && ');

  const explicit = process.env.DIFFGUARD_NATIVE_TEST_COMMAND;
  if (explicit) return explicit;

  const text = `${context.changedPaths.join('\n')}\n${context.diffText}`;
  if (/\.go\b|go\.mod\b/.test(text)) {
    const packages = selectChangedGoPackages(context.changedPaths, moduleRoot);
    return packages.length > 0 ? `go test ${packages.join(' ')}` : 'go test ./...';
  }
  if (/package\.json\b|\.tsx?\b/.test(text)) return 'npm test';
  if (/pyproject\.toml\b|requirements\.txt\b|\.py\b/.test(text)) {
    const tests = selectChangedPythonTests(context.changedPaths, moduleRoot);
    return tests.length > 0 ? `uv run pytest ${tests.join(' ')}` : 'uv run pytest';
  }
  return 'make test';
}

function isGoContext(context: Pick<CollectedContext, 'changedPaths' | 'diffText'>): boolean {
  const text = `${context.changedPaths.join('\n')}\n${context.diffText}`;
  return /\.go\b|go\.mod\b/.test(text);
}

function isPythonContext(context: Pick<CollectedContext, 'changedPaths' | 'diffText'>): boolean {
  const text = `${context.changedPaths.join('\n')}\n${context.diffText}`;
  return /pyproject\.toml\b|requirements\.txt\b|\.py\b/.test(text);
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
  return (context.source?.type === 'github-pr' || context.source?.type === 'gitlab-mr') && Boolean(context.source.baseSha || context.source.baseRef);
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

function resolveCheckoutSource(context: CollectedContext): NativeCheckoutSource | undefined {
  if (context.source?.type === 'gitlab-mr' && context.source.cloneUrl) {
    return {
      kind: 'git',
      cloneUrl: context.source.cloneUrl,
      baseRef: context.source.baseRef,
      baseSha: context.source.baseSha,
      headRef: context.source.headRef,
      headSha: context.source.headSha,
    };
  }

  const github = parseGitHubPullRequestUrl(context.rawInput.prUrl ?? context.source?.url);
  if (!github) return undefined;
  return {
    kind: 'github',
    cloneUrl: context.source?.cloneUrl ?? `https://github.com/${github.owner}/${github.repo}.git`,
    prNumber: github.number,
    baseRef: context.source?.baseRef,
    baseSha: context.source?.baseSha,
    headSha: context.source?.headSha,
  };
}

function buildCloneCommand(source: NativeCheckoutSource): string {
  if (source.kind === 'github') return `git clone --depth 1 ${shellArg(source.cloneUrl)} repo`;
  return `git clone --no-checkout ${shellArg(source.cloneUrl)} repo`;
}

function selectChangedPythonTests(changedPaths: string[], moduleRoot?: string): string[] {
  const tests: string[] = [];
  const seen = new Set<string>();
  for (const changedPath of changedPaths) {
    if (!changedPath.endsWith('.py')) continue;
    const relativePath = normalizePathInsideModule(changedPath, moduleRoot);
    const fileName = relativePath.split('/').pop() ?? '';
    if (!relativePath.includes('/tests/') && !relativePath.startsWith('tests/') && !/^test_.*\.py$/.test(fileName) && !/.*_test\.py$/.test(fileName)) {
      continue;
    }
    if (seen.has(relativePath)) continue;
    seen.add(relativePath);
    tests.push(relativePath);
  }
  return tests;
}

function normalizePathInsideModule(path: string, moduleRoot?: string): string {
  const normalizedModuleRoot = moduleRoot?.replace(/\/+$/, '');
  if (normalizedModuleRoot && (path === normalizedModuleRoot || path.startsWith(`${normalizedModuleRoot}/`))) {
    return path.slice(normalizedModuleRoot.length).replace(/^\/+/, '') || '.';
  }
  return path;
}

function isPythonCommand(command: string): boolean {
  return /^(uv run )?pytest\b|^python -m pytest\b/.test(command);
}

function normalizePythonCommand(command: string): string {
  if (command.startsWith('pytest ')) return `uv run ${command}`;
  if (command === 'pytest') return 'uv run pytest';
  if (command.startsWith('python -m pytest')) return command.replace(/^python -m pytest/, 'uv run pytest');
  return command;
}

function isNodeCommand(command: string): boolean {
  return /^(npm|pnpm|yarn) (test|run test|run build|run lint)\b/.test(command);
}

function buildDockerCommand(input: { image: string; repoDir: string; relativeWorkdir: string; command: string; env?: Record<string, string> }): string {
  return [
    'docker run --rm',
    '--network bridge',
    '--env HOME=/tmp',
    ...formatDockerEnvArgs(input.env),
    `--volume ${shellArg(`${input.repoDir}:/work`)}`,
    `--workdir ${shellArg(input.relativeWorkdir === '.' ? '/work' : `/work/${input.relativeWorkdir}`)}`,
    input.image,
    'bash -c',
    shellArg(input.command),
  ].join(' ');
}

function formatDockerEnvArgs(env: Record<string, string> | undefined): string[] {
  if (!env) return [];
  return Object.entries(env)
    .filter(([key]) => /^[A-Z_][A-Z0-9_]*$/.test(key))
    .map(([key]) => `--env ${key}`);
}

function normalizeRelativePath(path: string | undefined): string | undefined {
  if (!path) return undefined;
  const normalized = path.replace(/^\/+/, '').replace(/\/+$/, '');
  if (!normalized || normalized === '.') return undefined;
  if (normalized.includes('..')) return undefined;
  return normalized;
}

function runShellCommand(command: string, options: { cwd: string; timeoutMs: number; env?: Record<string, string> }): Promise<CommandResult> {
  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd: options.cwd,
      shell: true,
      env: { ...process.env, ...(options.env ?? {}) },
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
