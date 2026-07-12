import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, win32 } from 'node:path';
import type { CollectedContext } from '../collectors/contextCollector.js';
import { createCommandRunner, type CommandResult, type CommandRunner } from './commandRunner.js';

export type WorkspaceRevision = 'base' | 'head';

export interface WorkspaceHandle {
  rootDir: string;
  repoDir: string;
  baseDir?: string;
  headDir: string;
  baseRevision?: string;
  headRevision?: string;
  generatedDir: string;
  baseGeneratedDir?: string;
  source: NonNullable<CollectedContext['source']>;
  resolveGenerated(relativePath: string, revision?: WorkspaceRevision): string;
  cleanup(): Promise<void>;
}

export interface WorkspaceManagerOptions {
  run?: CommandRunner;
  makeTempDir?: () => Promise<string>;
  removeDir?: (path: string) => Promise<void>;
  cwd?: string;
}

export class WorkspacePreparationError extends Error {
  readonly category = 'environment';

  constructor(readonly stage: 'clone' | 'base' | 'head', message: string, options?: ErrorOptions) {
    super(`Environment workspace ${stage} stage failed: ${message}`, options);
    this.name = 'WorkspacePreparationError';
  }
}

export class WorkspaceManager {
  private readonly cwd: string;
  private readonly makeTempDir: () => Promise<string>;
  private readonly removeDir: (path: string) => Promise<void>;

  constructor(private readonly options: WorkspaceManagerOptions = {}) {
    this.cwd = resolve(options.cwd ?? process.cwd());
    this.makeTempDir = options.makeTempDir ?? (() => mkdtemp(join(tmpdir(), 'diffguard-pr-')));
    this.removeDir = options.removeDir ?? ((path) => rm(path, { recursive: true, force: true }));
  }

  async prepare(context: CollectedContext, testRunId: string = crypto.randomUUID()): Promise<WorkspaceHandle> {
    validateRunId(testRunId);
    const source = context.source ?? { type: 'file' as const, repoRoot: context.rawInput.repoRoot ?? this.cwd };
    if (source.type === 'file') return this.prepareLocal(source, context.rawInput.repoRoot, testRunId);
    return this.prepareRemote(source, testRunId);
  }

  private async prepareLocal(
    source: NonNullable<CollectedContext['source']>,
    inputRepoRoot: string | undefined,
    testRunId: string,
  ): Promise<WorkspaceHandle> {
    const headDir = await realpath(resolve(source.repoRoot ?? inputRepoRoot ?? this.cwd));
    const generatedDir = await createGeneratedDirectory(headDir, testRunId);
    let cleanupPromise: Promise<void> | undefined;
    return {
      rootDir: headDir,
      repoDir: headDir,
      headDir,
      generatedDir,
      source: { ...source, type: 'file', repoRoot: headDir },
      resolveGenerated: (relativePath, revision = 'head') => {
        if (revision === 'base') throw new Error('Base generated workspace is unavailable for a local source.');
        return resolveInsideGenerated(generatedDir, relativePath);
      },
      cleanup: () => {
        cleanupPromise ??= this.removeDir(generatedDir);
        return cleanupPromise;
      },
    };
  }

  private async prepareRemote(
    source: NonNullable<CollectedContext['source']>,
    testRunId: string,
  ): Promise<WorkspaceHandle> {
    if (!source.cloneUrl) throw new WorkspacePreparationError('clone', 'Remote source did not provide cloneUrl.');
    const rootDir = await this.makeTempDir();
    const repoDir = join(rootDir, 'repo');
    const baseDir = join(rootDir, 'base');
    const headDir = join(rootDir, 'head');
    const run = this.options.run ?? createCommandRunner({ approvedRoots: [rootDir] });
    let baseAdded = false;
    let headAdded = false;
    let cleanupPromise: Promise<void> | undefined;
    const cleanupRemote = (): Promise<void> => {
      cleanupPromise ??= this.cleanupRemote(run, repoDir, rootDir, {
        baseDir: baseAdded ? baseDir : undefined,
        headDir: headAdded ? headDir : undefined,
      });
      return cleanupPromise;
    };

    try {
      await runChecked(run, { bin: 'git', args: ['clone', '--no-checkout', source.cloneUrl, 'repo'], cwd: rootDir }, 'clone');

      let baseRevision: string | undefined;
      let baseGeneratedDir: string | undefined;
      const declaredBase = source.baseSha ?? source.baseRef;
      if (declaredBase) {
        const target = await fetchRevision(run, repoDir, declaredBase, Boolean(source.baseSha), 'base');
        await runChecked(run, { bin: 'git', args: ['worktree', 'add', '--detach', baseDir, target], cwd: repoDir }, 'base');
        baseAdded = true;
        baseRevision = await resolveHeadRevision(run, baseDir, source.baseSha ?? declaredBase, 'base');
        baseGeneratedDir = await createGeneratedDirectory(baseDir, testRunId);
      }

      let headTarget: string;
      if (source.type === 'github-pr' && source.prNumber) {
        const pullRef = `refs/pull/${source.prNumber}/head:refs/diffguard/head`;
        await runChecked(run, { bin: 'git', args: ['fetch', 'origin', pullRef], cwd: repoDir }, 'head');
        headTarget = source.headSha ?? 'refs/diffguard/head';
      } else if (source.headSha ?? source.headRef) {
        const declaredHead = (source.headSha ?? source.headRef) as string;
        headTarget = await fetchRevision(run, repoDir, declaredHead, Boolean(source.headSha), 'head');
      } else {
        headTarget = 'origin/HEAD';
      }
      await runChecked(run, { bin: 'git', args: ['worktree', 'add', '--detach', headDir, headTarget], cwd: repoDir }, 'head');
      headAdded = true;
      const headRevision = await resolveHeadRevision(run, headDir, source.headSha ?? source.headRef ?? headTarget, 'head');
      const generatedDir = await createGeneratedDirectory(headDir, testRunId);

      return {
        rootDir,
        repoDir,
        ...(baseAdded ? { baseDir } : {}),
        headDir,
        ...(baseRevision ? { baseRevision } : {}),
        headRevision,
        generatedDir,
        ...(baseGeneratedDir ? { baseGeneratedDir } : {}),
        source,
        resolveGenerated: (relativePath, revision = 'head') => {
          if (revision === 'base') {
            if (!baseGeneratedDir) throw new Error('Base generated workspace is unavailable because the source has no base revision.');
            return resolveInsideGenerated(baseGeneratedDir, relativePath);
          }
          return resolveInsideGenerated(generatedDir, relativePath);
        },
        cleanup: cleanupRemote,
      };
    } catch (error) {
      try {
        await cleanupRemote();
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'Workspace preparation and cleanup both failed.');
      }
      throw error;
    }
  }

  private async cleanupRemote(
    run: CommandRunner,
    repoDir: string,
    rootDir: string,
    worktrees: { baseDir?: string; headDir?: string },
  ): Promise<void> {
    const failures: unknown[] = [];
    for (const worktree of [worktrees.headDir, worktrees.baseDir]) {
      if (!worktree) continue;
      try {
        const result = await run({ bin: 'git', args: ['worktree', 'remove', '--force', worktree], cwd: repoDir });
        if (result.exitCode !== 0) failures.push(new Error(`git worktree remove failed: ${result.stderr}`));
      } catch (error) {
        failures.push(error);
      }
    }
    try {
      await this.removeDir(rootDir);
    } catch (error) {
      failures.push(error);
    }
    if (failures.length > 0) throw new AggregateError(failures, 'Workspace cleanup failed.');
  }
}

async function fetchRevision(
  run: CommandRunner,
  repoDir: string,
  revision: string,
  exactSha: boolean,
  stage: 'base' | 'head',
): Promise<string> {
  await runChecked(run, { bin: 'git', args: ['fetch', 'origin', revision], cwd: repoDir }, stage);
  return exactSha ? revision : 'FETCH_HEAD';
}

async function resolveHeadRevision(
  run: CommandRunner,
  worktree: string,
  fallback: string,
  stage: 'base' | 'head',
): Promise<string> {
  const result = await runChecked(run, { bin: 'git', args: ['rev-parse', 'HEAD'], cwd: worktree }, stage);
  return result.stdout.trim() || fallback;
}

async function runChecked(
  run: CommandRunner,
  spec: Parameters<CommandRunner>[0],
  stage: 'clone' | 'base' | 'head',
): Promise<CommandResult> {
  try {
    const commandResult = await run(spec);
    if (commandResult.exitCode !== 0 || commandResult.timedOut) {
      const detail = commandResult.timedOut ? 'command timed out' : commandResult.stderr || `exit code ${commandResult.exitCode}`;
      throw new WorkspacePreparationError(stage, `${spec.bin} ${spec.args[0] ?? 'command'}: ${detail}`);
    }
    return commandResult;
  } catch (error) {
    if (error instanceof WorkspacePreparationError) throw error;
    throw new WorkspacePreparationError(stage, `${spec.bin} ${spec.args[0] ?? 'command'}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

function validateRunId(value: string): void {
  if (!value || value === '.' || value === '..' || !/^[A-Za-z0-9._-]+$/.test(value)) {
    throw new Error('testRunId must be a non-empty path-safe identifier.');
  }
}

function resolveInsideGenerated(generatedDir: string, relativePath: string): string {
  if (!relativePath) throw new Error('Generated relative path must not be empty.');
  if (isAbsolute(relativePath) || win32.isAbsolute(relativePath)) throw new Error('Generated path must not be absolute.');
  if (relativePath.split(/[\\/]/).includes('..')) throw new Error('Generated path must not contain parent traversal.');
  const target = resolve(generatedDir, relativePath);
  if (!isWithin(generatedDir, target) || target === generatedDir) throw new Error('Generated path would escape its workspace.');

  assertExistingPathContained(generatedDir, target, 'Generated path would escape through a symlink.');
  return target;
}

async function createGeneratedDirectory(checkoutDir: string, testRunId: string): Promise<string> {
  const generatedDir = join(checkoutDir, '.diffguard', 'generated', testRunId);
  assertExistingPathContained(checkoutDir, generatedDir, 'Generated root would escape outside the repository through a symlink.');
  await mkdir(generatedDir, { recursive: true });
  assertExistingPathContained(checkoutDir, generatedDir, 'Generated root would escape outside the repository through a symlink.');
  return generatedDir;
}

function assertExistingPathContained(root: string, target: string, message: string): void {
  const realRoot = realpathSync(root);
  let existing = target;
  while (!existsSync(existing)) {
    const parent = resolve(existing, '..');
    if (parent === existing) break;
    existing = parent;
  }
  const realExisting = realpathSync(existing);
  if (!isWithin(realRoot, realExisting)) throw new Error(message);
}

function isWithin(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return path === '' || (!path.startsWith('..') && !isAbsolute(path));
}
