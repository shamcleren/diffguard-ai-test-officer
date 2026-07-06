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
}

export interface ExecuteNativeProjectInput {
  item: TestMatrixItem;
  context: CollectedContext;
  runCommand?: (command: string, options: { cwd: string; timeoutMs: number }) => Promise<CommandResult>;
  makeTempDir?: () => Promise<string>;
}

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

  const checkoutCommands = [
    `git clone --depth 1 https://github.com/${pr.owner}/${pr.repo}.git repo`,
    `git fetch origin pull/${pr.number}/head:diffguard-pr-${pr.number}`,
    `git checkout diffguard-pr-${pr.number}`,
  ];

  for (const [index, command] of checkoutCommands.entries()) {
    const result = await runCommand(command, { cwd: index === 0 ? root : repoDir, timeoutMs });
    if (result.exitCode !== 0) {
      return withFailure(input.item, 'environment', `PR checkout 失败：${command}`, result);
    }
  }

  const nativeTestCommand = selectNativeTestCommand(input.context);
  const testWorkdir = await resolveNativeTestWorkdir(repoDir, input.context);
  const testCommand = buildIsolatedTestCommand(nativeTestCommand, repoDir, relative(repoDir, testWorkdir) || '.');
  const result = await runCommand(testCommand, { cwd: testWorkdir, timeoutMs });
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

export async function resolveNativeTestWorkdir(repoDir: string, context: Pick<CollectedContext, 'changedPaths' | 'diffText' | 'rawInput'>): Promise<string> {
  if (!selectNativeTestCommand(context).startsWith('go test ')) return repoDir;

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
  if (nativeCommand.startsWith('go test ')) {
    const image = process.env.DIFFGUARD_GO_IMAGE ?? 'golang:1.23';
    const containerCommand = nativeCommand.replace(/^go\b/, '/usr/local/go/bin/go');
    return [
      'docker run --rm',
      '--network bridge',
      '--env HOME=/tmp',
      '--env GOCACHE=/tmp/go-cache',
      '--env GOMODCACHE=/tmp/go-mod',
      '--env GOPROXY=https://proxy.golang.org,direct',
      `--volume ${shellArg(`${repoDir}:/work`)}`,
      `--workdir ${shellArg(relativeWorkdir === '.' ? '/work' : `/work/${relativeWorkdir}`)}`,
      image,
      'bash -lc',
      shellArg(containerCommand),
    ].join(' ');
  }

  return nativeCommand;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export function selectNativeTestCommand(context: Pick<CollectedContext, 'changedPaths' | 'diffText'>): string {
  const explicit = process.env.DIFFGUARD_NATIVE_TEST_COMMAND;
  if (explicit) return explicit;

  const text = `${context.changedPaths.join('\n')}\n${context.diffText}`;
  if (/\.go\b|go\.mod\b/.test(text)) return 'go test ./...';
  if (/package\.json\b|\.tsx?\b/.test(text)) return 'npm test';
  if (/pyproject\.toml\b|requirements\.txt\b|\.py\b/.test(text)) return 'pytest';
  return 'make test';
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
