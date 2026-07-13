import crypto from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { WorkspaceHandle, WorkspaceRevision } from '../workspace/workspaceManager.js';
import { createCommandRunner, type CommandResult, type CommandRunner } from '../workspace/commandRunner.js';

const FULL_GIT_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const SAFE_COMPONENT = /[^A-Za-z0-9._-]/g;

export interface SandboxIntegrityAudit {
  clean: boolean;
  reason?: string;
}

export interface ExecutionSandbox {
  rootDir: string;
  checkoutDir: string;
  revision: string;
  auditIntegrity(): Promise<SandboxIntegrityAudit>;
  cleanup(): Promise<void>;
}

export interface ExecutionSandboxProvider {
  create(workspace: WorkspaceHandle, revision: WorkspaceRevision, actionId: string): Promise<ExecutionSandbox>;
}

export interface GitWorktreeExecutionSandboxProviderOptions {
  run?: CommandRunner;
  nonce?: () => string;
  commandTimeoutMs?: number;
}

interface IntegritySnapshot {
  head: string;
  unstaged: string;
  staged: string;
  refs: string;
  config: string;
  generatedTree: string;
}

const GENERATED_TREE_MAX_FILES = 1_024;
const GENERATED_TREE_MAX_BYTES = 4 * 1024 * 1024;
const GENERATED_TREE_MAX_FILE_BYTES = 512 * 1024;

export class GitWorktreeExecutionSandboxProvider implements ExecutionSandboxProvider {
  private readonly commandTimeoutMs: number;

  constructor(private readonly options: GitWorktreeExecutionSandboxProviderOptions = {}) {
    this.commandTimeoutMs = options.commandTimeoutMs ?? 30_000;
    if (!Number.isSafeInteger(this.commandTimeoutMs) || this.commandTimeoutMs <= 0) {
      throw new Error('Execution sandbox timeout must be a positive safe integer.');
    }
  }

  async create(workspace: WorkspaceHandle, revision: WorkspaceRevision, actionId: string): Promise<ExecutionSandbox> {
    const exactRevision = workspace.revisions[revision];
    if (!exactRevision || !FULL_GIT_OID.test(exactRevision)) {
      throw new Error('Execution sandbox requires an exact revision verified by WorkspaceManager.');
    }
    if (workspace.source.type === 'file') {
      throw new Error('Execution sandbox requires a detached remote workspace with an exact revision.');
    }

    const workspaceRoot = await realpath(resolve(workspace.rootDir));
    const repoDir = await realpath(resolve(workspace.repoDir));
    assertInside(workspaceRoot, repoDir, 'Repository');
    const executionRoot = join(workspaceRoot, '.diffguard-execution');
    await mkdir(executionRoot, { recursive: true, mode: 0o700 });
    const realExecutionRoot = await realpath(executionRoot);
    assertInside(workspaceRoot, realExecutionRoot, 'Execution root');

    const safeId = actionId.replace(SAFE_COMPONENT, '-').slice(0, 64) || 'action';
    const suppliedNonce = this.options.nonce?.();
    let sandboxRoot: string;
    if (suppliedNonce !== undefined) {
      const safeNonce = suppliedNonce.replace(SAFE_COMPONENT, '-').slice(0, 96);
      if (!safeNonce || safeNonce !== suppliedNonce) throw new Error('Execution sandbox nonce is invalid.');
      sandboxRoot = join(realExecutionRoot, `${safeId}-${revision}-${safeNonce}`);
      await mkdir(sandboxRoot, { mode: 0o700 });
    } else {
      sandboxRoot = await mkdtemp(join(realExecutionRoot, `${safeId}-${revision}-`));
    }
    assertInside(realExecutionRoot, sandboxRoot, 'Sandbox');
    const checkoutDir = join(sandboxRoot, 'checkout');
    const markerPath = join(sandboxRoot, '.diffguard-owner');
    const identity = crypto.randomUUID();
    await writeFile(markerPath, identity, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    const run = this.options.run ?? createCommandRunner({ approvedRoots: [workspaceRoot] });
    let worktreeAdded = false;
    let cleanupPromise: Promise<void> | undefined;
    const cleanup = (): Promise<void> => {
      cleanupPromise ??= (async () => {
        const failures: Error[] = [];
        if (worktreeAdded) {
          try {
            const result = await runWithTimeout(run, {
              bin: 'git', args: ['worktree', 'remove', '--force', '--', checkoutDir], cwd: repoDir,
            }, this.commandTimeoutMs);
            if (result.exitCode !== 0 || result.timedOut) failures.push(new Error('Execution worktree removal failed.'));
          } catch {
            failures.push(new Error('Execution worktree removal failed.'));
          }
          try {
            const prune = await runWithTimeout(run, {
              bin: 'git', args: ['worktree', 'prune', '--expire', 'now'], cwd: repoDir,
            }, this.commandTimeoutMs);
            if (prune.exitCode !== 0 || prune.timedOut) failures.push(new Error('Execution worktree metadata pruning failed.'));
          } catch {
            failures.push(new Error('Execution worktree metadata pruning failed.'));
          }
        }
        try {
          await rm(sandboxRoot, { recursive: true, force: true });
        } catch {
          failures.push(new Error('Execution sandbox directory removal failed.'));
        }
        if (failures.length > 0) throw new AggregateError(failures, 'Execution sandbox cleanup failed.');
      })();
      return cleanupPromise;
    };

    try {
      await checked(run, {
        bin: 'git', args: ['worktree', 'add', '--detach', '--', checkoutDir, exactRevision], cwd: repoDir,
      }, this.commandTimeoutMs, 'Execution worktree checkout failed.');
      worktreeAdded = true;
      const actualRevision = (await checked(run, {
        bin: 'git', args: ['rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}'], cwd: checkoutDir,
      }, this.commandTimeoutMs, 'Execution revision verification failed.')).stdout.trim();
      if (actualRevision !== exactRevision) throw new Error('Execution sandbox revision does not match the verified revision.');
      await copyGeneratedArtifacts(workspace, revision, checkoutDir);
      const baseline = await snapshotIntegrity(run, repoDir, checkoutDir, this.commandTimeoutMs);

      return {
        rootDir: sandboxRoot,
        checkoutDir,
        revision: actualRevision,
        auditIntegrity: async () => auditIntegrity(run, repoDir, checkoutDir, baseline, this.commandTimeoutMs),
        cleanup,
      };
    } catch (error) {
      try {
        await cleanup();
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'Execution sandbox preparation and cleanup both failed.');
      }
      throw error;
    }
  }
}

async function copyGeneratedArtifacts(
  workspace: WorkspaceHandle,
  revision: WorkspaceRevision,
  checkoutDir: string,
): Promise<void> {
  const sourceCheckout = revision === 'base' ? workspace.baseDir : workspace.headDir;
  const sourceGenerated = revision === 'base' ? workspace.baseGeneratedDir : workspace.generatedDir;
  if (!sourceCheckout || !sourceGenerated) return;
  let realSourceCheckout: string;
  let realSourceGenerated: string;
  try {
    [realSourceCheckout, realSourceGenerated] = await Promise.all([realpath(sourceCheckout), realpath(sourceGenerated)]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new Error('Generated execution artifacts could not be inspected.');
  }
  assertInside(realSourceCheckout, realSourceGenerated, 'Generated source');
  const generatedRelativePath = relative(realSourceCheckout, realSourceGenerated);
  if (!generatedRelativePath || generatedRelativePath.startsWith('..') || isAbsolute(generatedRelativePath)) {
    throw new Error('Generated execution artifact path is invalid.');
  }
  const target = join(checkoutDir, generatedRelativePath);
  const state = { files: 0, bytes: 0 };
  await copyOwnedTree(realSourceGenerated, target, state);
}

async function copyOwnedTree(
  source: string,
  target: string,
  state: { files: number; bytes: number },
): Promise<void> {
  const sourceStat = await lstat(source, { bigint: true });
  if (sourceStat.isSymbolicLink()) throw new Error('Generated execution artifacts must not contain symlinks.');
  if (sourceStat.isDirectory()) {
    await mkdir(target, { recursive: true, mode: 0o700 });
    const entries = await readdir(source);
    if (entries.length > 1_024) throw new Error('Generated execution artifact file-count limit exceeded.');
    for (const entry of entries.sort()) {
      if (!entry || entry === '.' || entry === '..') throw new Error('Generated execution artifact entry is invalid.');
      await copyOwnedTree(join(source, entry), join(target, entry), state);
    }
    return;
  }
  if (!sourceStat.isFile()) throw new Error('Generated execution artifacts must contain only regular files.');
  state.files += 1;
  state.bytes += Number(sourceStat.size);
  if (state.files > 1_024 || state.bytes > 4 * 1024 * 1024) throw new Error('Generated execution artifact limits exceeded.');
  const data = await readFile(source);
  await writeFile(target, data, { flag: 'wx', mode: 0o600 });
}

async function snapshotIntegrity(
  run: CommandRunner,
  repoDir: string,
  checkoutDir: string,
  timeoutMs: number,
): Promise<IntegritySnapshot> {
  const [head, unstaged, staged, refs, config, generatedTree] = await Promise.all([
    checked(run, { bin: 'git', args: ['rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}'], cwd: checkoutDir }, timeoutMs, 'Integrity HEAD inspection failed.'),
    checked(run, { bin: 'git', args: ['diff', '--binary', '--no-ext-diff', 'HEAD', '--'], cwd: checkoutDir }, timeoutMs, 'Integrity worktree inspection failed.'),
    checked(run, { bin: 'git', args: ['diff', '--binary', '--no-ext-diff', '--cached', '--'], cwd: checkoutDir }, timeoutMs, 'Integrity index inspection failed.'),
    checked(run, { bin: 'git', args: ['for-each-ref', '--format=%(refname) %(objectname)'], cwd: repoDir }, timeoutMs, 'Integrity ref inspection failed.'),
    checked(run, { bin: 'git', args: ['config', '--local', '--list'], cwd: repoDir }, timeoutMs, 'Integrity config inspection failed.'),
    digestGeneratedTree(checkoutDir),
  ]);
  return {
    head: head.stdout.trim(), unstaged: unstaged.stdout, staged: staged.stdout,
    refs: refs.stdout, config: config.stdout, generatedTree,
  };
}

async function auditIntegrity(
  run: CommandRunner,
  repoDir: string,
  checkoutDir: string,
  baseline: IntegritySnapshot,
  timeoutMs: number,
): Promise<SandboxIntegrityAudit> {
  try {
    const current = await snapshotIntegrity(run, repoDir, checkoutDir, timeoutMs);
    if (current.head !== baseline.head) return { clean: false, reason: 'Sandbox commit or HEAD changed during execution.' };
    if (current.refs !== baseline.refs) return { clean: false, reason: 'Repository refs changed during execution.' };
    if (current.config !== baseline.config) return { clean: false, reason: 'Repository git config changed during execution.' };
    if (current.generatedTree !== baseline.generatedTree) {
      return { clean: false, reason: 'Generated execution artifacts changed during execution.' };
    }
    if (current.unstaged !== baseline.unstaged || current.staged !== baseline.staged) {
      return { clean: false, reason: 'Tracked source mutation was detected in the execution sandbox.' };
    }
    return { clean: true };
  } catch {
    return { clean: false, reason: 'Sandbox integrity could not be verified after execution.' };
  }
}

async function digestGeneratedTree(checkoutDir: string): Promise<string> {
  const root = join(checkoutDir, '.diffguard', 'generated');
  let rootStat;
  try {
    rootStat = await lstat(root, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return crypto.createHash('sha256').update('missing').digest('hex');
    throw new Error('Generated execution artifact integrity could not be inspected.');
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error('Generated execution artifact integrity could not be inspected.');
  }
  const records: string[] = [];
  const state = { files: 0, bytes: 0 };
  await collectGeneratedTree(root, '', records, state);
  return crypto.createHash('sha256').update(records.join('\n')).digest('hex');
}

async function collectGeneratedTree(
  directory: string,
  relativeDirectory: string,
  records: string[],
  state: { files: number; bytes: number },
): Promise<void> {
  if (relativeDirectory) records.push(`d\0${relativeDirectory}`);
  const entries = (await readdir(directory)).sort(compareCodeUnits);
  if (entries.length > GENERATED_TREE_MAX_FILES) throw new Error('Generated execution artifact integrity limit exceeded.');
  for (const name of entries) {
    validatePortableArtifactName(name);
    const relativePath = relativeDirectory ? `${relativeDirectory}/${name}` : name;
    const path = join(directory, name);
    const stat = await lstat(path, { bigint: true });
    if (stat.isSymbolicLink()) throw new Error('Generated execution artifact integrity could not be inspected.');
    if (stat.isDirectory()) {
      await collectGeneratedTree(path, relativePath, records, state);
      continue;
    }
    if (!stat.isFile()) throw new Error('Generated execution artifact integrity could not be inspected.');
    state.files += 1;
    const size = Number(stat.size);
    state.bytes += size;
    if (state.files > GENERATED_TREE_MAX_FILES
      || size > GENERATED_TREE_MAX_FILE_BYTES
      || state.bytes > GENERATED_TREE_MAX_BYTES) {
      throw new Error('Generated execution artifact integrity limit exceeded.');
    }
    const digest = crypto.createHash('sha256').update(await readFile(path)).digest('hex');
    records.push(`f\0${relativePath}\0${size}\0${digest}`);
  }
}

function validatePortableArtifactName(name: string): void {
  if (!name || name === '.' || name === '..' || name.length > 255 || !/^[A-Za-z0-9._-]+$/.test(name)) {
    throw new Error('Generated execution artifact integrity could not be inspected.');
  }
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

async function checked(
  run: CommandRunner,
  spec: Parameters<CommandRunner>[0],
  timeoutMs: number,
  message: string,
): Promise<CommandResult> {
  const result = await runWithTimeout(run, spec, timeoutMs);
  if (result.exitCode !== 0 || result.timedOut) throw new Error(message);
  return result;
}

function runWithTimeout(run: CommandRunner, spec: Parameters<CommandRunner>[0], timeoutMs: number): Promise<CommandResult> {
  return run({ ...spec, timeoutMs: spec.timeoutMs ?? timeoutMs });
}

function assertInside(root: string, candidate: string, label: string): void {
  const path = relative(root, candidate);
  if (path === '' || (!path.startsWith('..') && !isAbsolute(path))) return;
  throw new Error(`${label} path escapes the approved workspace root.`);
}
