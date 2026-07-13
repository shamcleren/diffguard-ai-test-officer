import { constants, existsSync, realpathSync } from 'node:fs';
import { link, lstat, mkdir, mkdtemp, open, readFile, realpath, rename, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, win32 } from 'node:path';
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
  /** Exact revisions verified by WorkspaceManager for each prepared checkout. */
  revisions: Readonly<{ base?: string; head?: string }>;
  generatedDir: string;
  baseGeneratedDir?: string;
  source: NonNullable<CollectedContext['source']>;
  /** Read-only path locator. Use writeGenerated for security-sensitive writes. */
  resolveGenerated(relativePath: string, revision?: WorkspaceRevision): string;
  /** Read-only validation that the generated target is safe and absent. */
  preflightGenerated(relativePath: string, revision?: WorkspaceRevision): Promise<string>;
  /** Removes only a regular file created by this handle; pre-existing files are untouched. */
  removeGenerated(relativePath: string, revision?: WorkspaceRevision): Promise<void>;
  /**
   * Irreversibly closes generated mutation before any untrusted runner starts.
   * Task 8/9 must call this after materialization and before process/browser launch.
   * Node lacks openat/unlinkat, so this lifecycle boundary cannot eliminate the
   * final path-operation race against a malicious same-UID external process;
   * platform directory-handle primitives remain a future hardening capability.
   */
  markExecutionStarted(): void;
  /**
   * Creates a new file through an exclusive same-directory temporary file and
   * atomic publish. Node does not expose openat-style directory handles, so a
   * privileged concurrent parent-directory symlink swap remains a residual
   * platform TOCTOU risk between validation and open.
   */
  writeGenerated(relativePath: string, data: string | Uint8Array, revision?: WorkspaceRevision): Promise<string>;
  cleanup(): Promise<void>;
}

export interface WorkspaceManagerOptions {
  run?: CommandRunner;
  makeTempDir?: () => Promise<string>;
  /** Test seam: implementations must stop mutation and settle promptly after signal.abort. */
  removeDir?: (path: string, signal: AbortSignal) => Promise<void>;
  cwd?: string;
  commandTimeoutMs?: number;
  trustedTestPolicy?: {
    allowLocalCloneUrls?: boolean;
    allowSyntheticMetadata?: boolean;
    allowMissingSourceUrl?: boolean;
  };
  /** Test seam invoked after the first quarantine identity inspection. */
  afterGeneratedQuarantineInspect?: (quarantinePath: string, targetPath: string) => Promise<void>;
}

interface GeneratedOwnership {
  checkoutDir: string;
  dir: string;
  realDir: string;
  markerPath: string;
  identity: string;
  createdFiles: Map<string, { dev: bigint; ino: bigint }>;
  afterQuarantineInspect?: WorkspaceManagerOptions['afterGeneratedQuarantineInspect'];
  sealed: boolean;
}

interface RemoteCleanupRequest {
  run: CommandRunner;
  repoDir: string;
  rootDir: string;
  worktrees: { baseDir?: string; headDir?: string };
  generated: GeneratedOwnership[];
  signal: AbortSignal;
  deadline: number;
}

const OWNER_MARKER = '.diffguard-owner';
const DEFAULT_GIT_TIMEOUT_MS = 2 * 60_000;
export const FULL_GIT_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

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
  private readonly removeDir?: WorkspaceManagerOptions['removeDir'];
  private readonly commandTimeoutMs: number;

  constructor(private readonly options: WorkspaceManagerOptions = {}) {
    this.cwd = resolve(options.cwd ?? process.cwd());
    this.makeTempDir = options.makeTempDir ?? (() => mkdtemp(join(tmpdir(), 'diffguard-pr-')));
    this.removeDir = options.removeDir;
    this.commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
    if (!Number.isSafeInteger(this.commandTimeoutMs) || this.commandTimeoutMs <= 0) {
      throw new Error('Workspace commandTimeoutMs must be a positive safe integer.');
    }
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
    const generated = await createGeneratedDirectory(headDir, testRunId, this.options.afterGeneratedQuarantineInspect);
    let cleanupPromise: Promise<void> | undefined;
    return {
      rootDir: headDir,
      repoDir: headDir,
      headDir,
      generatedDir: generated.dir,
      // Local sources are not detached/verified by WorkspaceManager, so they do
      // not advertise revision-bound evidence as trusted.
      revisions: Object.freeze({}),
      source: { ...source, type: 'file', repoRoot: headDir },
      resolveGenerated: (relativePath, revision = 'head') => {
        if (revision === 'base') throw new Error('Base generated workspace is unavailable for a local source.');
        return resolveInsideGenerated(generated.dir, relativePath);
      },
      preflightGenerated: (relativePath, revision = 'head') => {
        if (revision === 'base') return Promise.reject(new Error('Base generated workspace is unavailable for a local source.'));
        return preflightOwnedGenerated(generated, relativePath);
      },
      removeGenerated: (relativePath, revision = 'head') => {
        if (revision === 'base') return Promise.reject(new Error('Base generated workspace is unavailable for a local source.'));
        return removeOwnedGenerated(generated, relativePath);
      },
      markExecutionStarted: () => { generated.sealed = true; },
      writeGenerated: (relativePath, data, revision = 'head') => {
        if (revision === 'base') return Promise.reject(new Error('Base generated workspace is unavailable for a local source.'));
        return writeOwnedGenerated(generated, relativePath, data);
      },
      cleanup: () => {
        cleanupPromise ??= runCleanupWithDeadline(
          (signal, deadline) => cleanupOwnedGenerated(generated, this.removeDir, signal, deadline),
          this.commandTimeoutMs,
        );
        return cleanupPromise;
      },
    };
  }

  private async prepareRemote(
    source: NonNullable<CollectedContext['source']>,
    testRunId: string,
  ): Promise<WorkspaceHandle> {
    validateRemoteSource(source, this.options.trustedTestPolicy);
    const rootDir = await this.makeTempDir();
    const repoDir = join(rootDir, 'repo');
    const baseDir = join(rootDir, 'base');
    const headDir = join(rootDir, 'head');
    const rawRun = this.options.run ?? createCommandRunner({ approvedRoots: [rootDir] });
    const run = withDefaultTimeout(rawRun, this.commandTimeoutMs);
    let baseAdded = false;
    let headAdded = false;
    let baseGenerated: GeneratedOwnership | undefined;
    let headGenerated: GeneratedOwnership | undefined;
    let cleanupPromise: Promise<void> | undefined;
    const cleanupRemote = (): Promise<void> => {
      cleanupPromise ??= runCleanupWithDeadline(
        (signal, deadline) => this.cleanupRemote({
          run,
          repoDir,
          rootDir,
          worktrees: {
            baseDir: baseAdded ? baseDir : undefined,
            headDir: headAdded ? headDir : undefined,
          },
          generated: [headGenerated, baseGenerated].filter((value): value is GeneratedOwnership => Boolean(value)),
          signal,
          deadline,
        }),
        this.commandTimeoutMs,
      );
      return cleanupPromise;
    };

    try {
      await runChecked(run, { bin: 'git', args: ['clone', '--no-checkout', '--', source.cloneUrl as string, 'repo'], cwd: rootDir }, 'clone');

      let baseRevision: string | undefined;
      let baseGeneratedDir: string | undefined;
      const declaredBase = source.baseRef ?? source.baseSha;
      if (declaredBase) {
        await runChecked(run, { bin: 'git', args: ['fetch', '--', 'origin', declaredBase], cwd: repoDir }, 'base');
        const target = source.baseSha ?? 'FETCH_HEAD';
        await runChecked(run, { bin: 'git', args: ['worktree', 'add', '--detach', '--', baseDir, target], cwd: repoDir }, 'base');
        baseAdded = true;
        baseRevision = await resolveHeadRevision(run, baseDir, target, 'base', source.baseSha);
        baseGenerated = await createGeneratedDirectory(baseDir, testRunId, this.options.afterGeneratedQuarantineInspect);
        baseGeneratedDir = baseGenerated.dir;
      }

      const headTarget = await resolveHeadTarget(run, repoDir, source);
      await runChecked(run, { bin: 'git', args: ['worktree', 'add', '--detach', '--', headDir, headTarget], cwd: repoDir }, 'head');
      headAdded = true;
      const headRevision = await resolveHeadRevision(run, headDir, headTarget, 'head', source.headSha);
      headGenerated = await createGeneratedDirectory(headDir, testRunId, this.options.afterGeneratedQuarantineInspect);
      const generatedDir = headGenerated.dir;

      return {
        rootDir,
        repoDir,
        ...(baseAdded ? { baseDir } : {}),
        headDir,
        ...(baseRevision ? { baseRevision } : {}),
        headRevision,
        revisions: Object.freeze({ ...(baseRevision ? { base: baseRevision } : {}), head: headRevision }),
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
        preflightGenerated: (relativePath, revision = 'head') => {
          if (revision === 'base') {
            if (!baseGenerated) return Promise.reject(new Error('Base generated workspace is unavailable because the source has no base revision.'));
            return preflightOwnedGenerated(baseGenerated, relativePath);
          }
          return preflightOwnedGenerated(headGenerated as GeneratedOwnership, relativePath);
        },
        removeGenerated: (relativePath, revision = 'head') => {
          if (revision === 'base') {
            if (!baseGenerated) return Promise.reject(new Error('Base generated workspace is unavailable because the source has no base revision.'));
            return removeOwnedGenerated(baseGenerated, relativePath);
          }
          return removeOwnedGenerated(headGenerated as GeneratedOwnership, relativePath);
        },
        markExecutionStarted: () => {
          if (baseGenerated) baseGenerated.sealed = true;
          (headGenerated as GeneratedOwnership).sealed = true;
        },
        writeGenerated: (relativePath, data, revision = 'head') => {
          if (revision === 'base') {
            if (!baseGenerated) return Promise.reject(new Error('Base generated workspace is unavailable because the source has no base revision.'));
            return writeOwnedGenerated(baseGenerated, relativePath, data);
          }
          return writeOwnedGenerated(headGenerated as GeneratedOwnership, relativePath, data);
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

  private async cleanupRemote(request: RemoteCleanupRequest): Promise<void> {
    const { run, repoDir, rootDir, worktrees, generated, signal, deadline } = request;
    const failures: unknown[] = [];
    for (const ownership of generated) {
      throwIfCleanupAborted(signal);
      try {
        await assertGeneratedOwnership(ownership);
      } catch {
        failures.push(new Error('Generated workspace ownership validation failed before cleanup.'));
      }
      throwIfCleanupAborted(signal);
    }
    if (failures.length > 0) throw new AggregateError(failures, 'Workspace cleanup failed.');
    for (const worktree of [worktrees.headDir, worktrees.baseDir]) {
      if (!worktree) continue;
      throwIfCleanupAborted(signal);
      try {
        const commandResult = await run({
          bin: 'git',
          args: ['worktree', 'remove', '--force', '--', worktree],
          cwd: repoDir,
          timeoutMs: remainingCleanupMs(deadline),
        });
        if (commandResult.exitCode !== 0) failures.push(new Error(`git worktree remove failed with exit code ${commandResult.exitCode}.`));
      } catch {
        failures.push(new Error('git worktree remove could not be completed.'));
      }
      throwIfCleanupAborted(signal);
    }
    try {
      await removeDirectory(rootDir, this.removeDir, signal, deadline);
    } catch {
      throwIfCleanupAborted(signal);
      failures.push(new Error('Temporary workspace directory removal could not be completed.'));
    }
    if (failures.length > 0) throw new AggregateError(failures, 'Workspace cleanup failed.');
  }
}

async function resolveHeadTarget(
  run: CommandRunner,
  repoDir: string,
  source: NonNullable<CollectedContext['source']>,
): Promise<string> {
  if (source.type === 'github-pr' && source.prNumber) {
    const pullRef = `refs/pull/${source.prNumber}/head:refs/diffguard/head`;
    if (await tryFetch(run, repoDir, 'origin', pullRef)) return source.headSha ?? 'refs/diffguard/head';
    return resolveFallbackHeadTarget(run, repoDir, source);
  }
  if (source.type === 'gitlab-mr' && source.mrNumber) {
    const mergeRequestRef = `refs/merge-requests/${source.mrNumber}/head:refs/diffguard/head`;
    if (await tryFetch(run, repoDir, 'origin', mergeRequestRef)) return source.headSha ?? 'refs/diffguard/head';
    return resolveFallbackHeadTarget(run, repoDir, source);
  }

  return resolveFallbackHeadTarget(run, repoDir, source);
}

async function resolveFallbackHeadTarget(
  run: CommandRunner,
  repoDir: string,
  source: NonNullable<CollectedContext['source']>,
): Promise<string> {
  let remote = 'origin';
  if (source.headCloneUrl && source.headCloneUrl !== source.cloneUrl) {
    remote = 'diffguard-head';
    await runChecked(run, { bin: 'git', args: ['remote', 'add', '--', remote, source.headCloneUrl], cwd: repoDir }, 'head');
  }
  const fetchTargets = [source.headRef, source.headSha].filter((target): target is string => Boolean(target));
  for (const fetchTarget of fetchTargets) {
    if (await tryFetch(run, repoDir, remote, fetchTarget)) return source.headSha ?? 'FETCH_HEAD';
  }
  if (fetchTargets.length === 0) return 'origin/HEAD';
  throw new WorkspacePreparationError('head', 'git fetch failed for all advertised head revisions.');
}

async function tryFetch(run: CommandRunner, repoDir: string, remote: string, fetchTarget: string): Promise<boolean> {
  try {
    const commandResult = await run({ bin: 'git', args: ['fetch', '--', remote, fetchTarget], cwd: repoDir });
    return commandResult.exitCode === 0 && !commandResult.timedOut;
  } catch {
    return false;
  }
}

async function resolveHeadRevision(
  run: CommandRunner,
  worktree: string,
  fallback: string,
  stage: 'base' | 'head',
  expectedSha?: string,
): Promise<string> {
  const commandResult = await runChecked(run, {
    bin: 'git',
    args: ['rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}'],
    cwd: worktree,
  }, stage);
  const revision = commandResult.stdout.trim() || fallback;
  if (expectedSha && revision !== expectedSha) {
    throw new WorkspacePreparationError(stage, 'checked out revision does not match the declared SHA.');
  }
  return revision;
}

async function runChecked(
  run: CommandRunner,
  spec: Parameters<CommandRunner>[0],
  stage: 'clone' | 'base' | 'head',
): Promise<CommandResult> {
  try {
    const commandResult = await run(spec);
    if (commandResult.exitCode !== 0 || commandResult.timedOut) {
      const detail = commandResult.timedOut ? 'command timed out' : `exit code ${commandResult.exitCode}`;
      throw new WorkspacePreparationError(stage, `${spec.bin} ${spec.args[0] ?? 'command'}: ${detail}`);
    }
    return commandResult;
  } catch (error) {
    if (error instanceof WorkspacePreparationError) throw error;
    throw new WorkspacePreparationError(stage, `${spec.bin} ${spec.args[0] ?? 'command'} could not be completed.`);
  }
}

function withDefaultTimeout(run: CommandRunner, timeoutMs: number): CommandRunner {
  return (spec) => run({ ...spec, timeoutMs: spec.timeoutMs ?? timeoutMs });
}

function validateRemoteSource(
  source: NonNullable<CollectedContext['source']>,
  trustedTestPolicy: WorkspaceManagerOptions['trustedTestPolicy'],
): void {
  if (source.type === 'github-pr' && (!Number.isSafeInteger(source.prNumber) || (source.prNumber as number) <= 0)) {
    throw new WorkspacePreparationError('clone', 'GitHub pull request number must be a positive integer.');
  }
  if (source.type === 'gitlab-mr' && (!Number.isSafeInteger(source.mrNumber) || (source.mrNumber as number) <= 0)) {
    throw new WorkspacePreparationError('clone', 'GitLab merge request number must be a positive integer.');
  }
  for (const [name, sha] of [['base', source.baseSha], ['head', source.headSha]] as const) {
    if (sha && !trustedTestPolicy?.allowSyntheticMetadata && !FULL_GIT_OID.test(sha)) {
      throw new WorkspacePreparationError('clone', `${name} SHA must be a full 40 or 64 character hexadecimal object ID.`);
    }
  }
  for (const [name, ref] of [['base', source.baseRef], ['head', source.headRef]] as const) {
    if (ref && !isConservativeGitRef(ref)) throw new WorkspacePreparationError('clone', `${name} ref is not a safe advertised Git ref.`);
  }
  if (!source.url && !trustedTestPolicy?.allowMissingSourceUrl) {
    throw new WorkspacePreparationError('clone', 'Remote source must provide a change source URL.');
  }
  const expectedAuthority = source.url ? validatedSourceAuthority(source.url) : undefined;
  validateCloneUrl(source.cloneUrl, expectedAuthority, trustedTestPolicy?.allowLocalCloneUrls);
  if (source.headCloneUrl) validateCloneUrl(source.headCloneUrl, expectedAuthority, trustedTestPolicy?.allowLocalCloneUrls);
}

function isConservativeGitRef(ref: string): boolean {
  if (!ref || ref.startsWith('-') || ref.endsWith('/') || ref.endsWith('.') || ref.includes('..') || ref.includes('//')) return false;
  if (/[\u0000-\u0020\u007f~^:?*\[\\]/.test(ref) || ref.includes('@{')) return false;
  return ref.split('/').every((segment) => Boolean(segment) && segment !== '.' && segment !== '..' && !segment.endsWith('.lock'));
}

interface SourceAuthority {
  hostname: string;
  port: number;
}

function validatedSourceAuthority(value: string): SourceAuthority {
  try {
    const parsed = new URL(value);
    if (
      parsed.protocol !== 'https:'
      || parsed.username
      || parsed.password
      || parsed.search
      || parsed.hash
      || !parsed.hostname
    ) throw new Error();
    return { hostname: parsed.hostname.toLowerCase(), port: parsed.port ? Number(parsed.port) : 443 };
  } catch {
    throw new WorkspacePreparationError('clone', 'Change source URL must be credential-free HTTPS without query or fragment.');
  }
}

function validateCloneUrl(value: string | undefined, expected: SourceAuthority | undefined, allowLocal = false): void {
  if (!value) throw new WorkspacePreparationError('clone', 'Remote source did not provide clone URL.');
  if (allowLocal && isAbsolute(value)) return;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new WorkspacePreparationError('clone', 'Clone URL protocol must be HTTPS or SSH.');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'ssh:') {
    throw new WorkspacePreparationError('clone', 'Clone URL protocol must be HTTPS or SSH.');
  }
  if (parsed.search || parsed.hash) throw new WorkspacePreparationError('clone', 'Clone URL must not contain query or fragment.');
  if (!parsed.hostname || !parsed.pathname || parsed.pathname === '/' || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new WorkspacePreparationError('clone', 'Clone URL is invalid.');
  }
  if (parsed.protocol === 'https:' && (parsed.username || parsed.password)) {
    throw new WorkspacePreparationError('clone', 'HTTPS clone URL must not contain userinfo or credentials.');
  }
  if (parsed.protocol === 'ssh:' && (parsed.username !== 'git' || parsed.password || (parsed.port && parsed.port !== '22'))) {
    throw new WorkspacePreparationError('clone', 'SSH clone URL must use the git username, no password, and port 22.');
  }
  if (expected && parsed.hostname.toLowerCase() !== expected.hostname) {
    throw new WorkspacePreparationError('clone', 'Clone URL host must match the change source host.');
  }
  const clonePort = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 22);
  if (expected && parsed.protocol === 'https:' && clonePort !== expected.port) {
    throw new WorkspacePreparationError('clone', 'HTTPS clone URL port must match the change source port.');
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

async function createGeneratedDirectory(
  checkoutDir: string,
  testRunId: string,
  afterQuarantineInspect?: WorkspaceManagerOptions['afterGeneratedQuarantineInspect'],
): Promise<GeneratedOwnership> {
  const generatedRoot = join(checkoutDir, '.diffguard', 'generated');
  assertExistingPathContained(checkoutDir, generatedRoot, 'Generated root would escape outside the repository through a symlink.');
  await mkdir(generatedRoot, { recursive: true, mode: 0o700 });
  assertExistingPathContained(checkoutDir, generatedRoot, 'Generated root would escape outside the repository through a symlink.');
  const dir = await mkdtemp(join(generatedRoot, `${testRunId}-`));
  const identity = crypto.randomUUID();
  const markerPath = join(dir, OWNER_MARKER);
  const marker = await open(markerPath, 'wx', 0o600);
  try {
    await marker.writeFile(identity, 'utf8');
  } finally {
    await marker.close();
  }
  return {
    checkoutDir,
    dir,
    realDir: await realpath(dir),
    markerPath,
    identity,
    createdFiles: new Map(),
    afterQuarantineInspect,
    sealed: false,
  };
}

async function writeOwnedGenerated(
  ownership: GeneratedOwnership,
  relativePath: string,
  data: string | Uint8Array,
): Promise<string> {
  assertGeneratedMutationOpen(ownership);
  await assertGeneratedOwnership(ownership);
  const target = resolveInsideGenerated(ownership.dir, relativePath);
  await ensureSafeGeneratedParents(ownership, relativePath);
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
  const temporary = join(dirname(target), `.${basename(target)}.tmp-${crypto.randomUUID()}`);
  let file: Awaited<ReturnType<typeof open>> | undefined;
  let fileIdentity: { dev: bigint; ino: bigint } | undefined;
  try {
    file = await open(temporary, flags, 0o600);
    await file.writeFile(data);
    await file.sync();
    const status = await file.stat({ bigint: true });
    fileIdentity = { dev: status.dev, ino: status.ino };
    await file.close();
    file = undefined;
    await link(temporary, target);
    ownership.createdFiles.set(target, fileIdentity as { dev: bigint; ino: bigint });
  } finally {
    try {
      if (file) await file.close();
    } finally {
      await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
    }
  }
  return target;
}

async function removeOwnedGenerated(ownership: GeneratedOwnership, relativePath: string): Promise<void> {
  assertGeneratedMutationOpen(ownership);
  await assertGeneratedOwnership(ownership);
  const target = resolveInsideGenerated(ownership.dir, relativePath);
  const expected = ownership.createdFiles.get(target);
  if (!expected) return;
  const quarantine = join(dirname(target), `.diffguard-rollback-${ownership.identity}-${crypto.randomUUID()}`);
  try {
    await rename(target, quarantine);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      ownership.createdFiles.delete(target);
      return;
    }
    throw new Error('Generated rollback target could not be quarantined.');
  }
  let status;
  try {
    status = await lstat(quarantine, { bigint: true });
  } catch {
    throw new AggregateError([new Error('Generated rollback identity check failed.')], 'Generated rollback identity or restore failed.');
  }
  await ownership.afterQuarantineInspect?.(quarantine, target);
  const verifiedQuarantine = join(dirname(target), `.diffguard-rollback-${ownership.identity}-${crypto.randomUUID()}`);
  try {
    await rename(quarantine, verifiedQuarantine);
    status = await lstat(verifiedQuarantine, { bigint: true });
  } catch {
    throw new AggregateError([new Error('Generated rollback post-inspection quarantine failed.')], 'Generated rollback identity or restore failed.');
  }
  if (status.isFile() && !status.isSymbolicLink() && status.dev === expected.dev && status.ino === expected.ino) {
    try {
      await unlink(verifiedQuarantine);
      ownership.createdFiles.delete(target);
      return;
    } catch {
      throw new Error('Generated rollback quarantine could not be removed.');
    }
  }

  const failures: Error[] = [new Error('Generated rollback target identity does not match.')];
  try {
    await link(verifiedQuarantine, target);
    await unlink(verifiedQuarantine);
  } catch {
    failures.push(new Error('Generated rollback target could not be safely restored; quarantine was preserved.'));
  }
  throw new AggregateError(failures, 'Generated rollback identity or restore failed.');
}

async function preflightOwnedGenerated(
  ownership: GeneratedOwnership,
  relativePath: string,
): Promise<string> {
  assertGeneratedMutationOpen(ownership);
  await assertGeneratedOwnership(ownership);
  const target = resolveInsideGenerated(ownership.dir, relativePath);
  const segments = relativePath.split(/[\\/]/).slice(0, -1);
  let parent = ownership.dir;
  for (const segment of segments) {
    parent = join(parent, segment);
    try {
      const status = await lstat(parent);
      if (status.isSymbolicLink() || !status.isDirectory()) {
        throw new Error('Generated parent must be a real directory, not a symlink.');
      }
      if (!isWithin(ownership.realDir, await realpath(parent))) {
        throw new Error('Generated parent would escape through a symlink.');
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return target;
      throw error;
    }
  }
  try {
    await lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return target;
    throw error;
  }
  throw new Error('Generated artifact target already exists.');
}

function assertGeneratedMutationOpen(ownership: GeneratedOwnership): void {
  if (ownership.sealed) throw new Error('Generated workspace is sealed because execution has started.');
}

async function ensureSafeGeneratedParents(ownership: GeneratedOwnership, relativePath: string): Promise<void> {
  const segments = relativePath.split(/[\\/]/).slice(0, -1);
  let parent = ownership.dir;
  for (const segment of segments) {
    parent = join(parent, segment);
    try {
      const status = await lstat(parent);
      if (status.isSymbolicLink() || !status.isDirectory()) throw new Error('Generated parent must be a real directory, not a symlink.');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await mkdir(parent, { mode: 0o700 });
    }
    const realParent = await realpath(parent);
    if (!isWithin(ownership.realDir, realParent)) throw new Error('Generated parent would escape through a symlink.');
  }
}

async function cleanupOwnedGenerated(
  ownership: GeneratedOwnership,
  removeDir: WorkspaceManagerOptions['removeDir'],
  signal: AbortSignal,
  deadline: number,
): Promise<void> {
  throwIfCleanupAborted(signal);
  await assertGeneratedOwnership(ownership);
  throwIfCleanupAborted(signal);
  await removeDirectory(ownership.dir, removeDir, signal, deadline);
}

async function runCleanupWithDeadline(
  operation: (signal: AbortSignal, deadline: number) => Promise<void>,
  timeoutMs: number,
): Promise<void> {
  const controller = new AbortController();
  const deadline = Date.now() + timeoutMs;
  const cleanupOperation = operation(controller.signal, deadline);
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      cleanupOperation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(cleanupTimeoutError());
        }, timeoutMs);
      }),
    ]);
  } catch (error) {
    if (!controller.signal.aborted) throw error;
    // Do not return while an aborted remover or its owned subprocess can still mutate.
    await cleanupOperation.catch(() => undefined);
    throw cleanupTimeoutError();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function removeDirectory(
  path: string,
  injected: WorkspaceManagerOptions['removeDir'],
  signal: AbortSignal,
  deadline: number,
): Promise<void> {
  throwIfCleanupAborted(signal);
  if (injected) {
    await injected(path, signal);
    throwIfCleanupAborted(signal);
    return;
  }

  const run = createCommandRunner({ approvedRoots: [dirname(path)] });
  const result = await run({
    bin: process.execPath,
    args: [
      '-e',
      "require('node:fs/promises').rm(process.argv[1],{recursive:true,force:true}).catch(()=>{process.exitCode=1})",
      path,
    ],
    cwd: dirname(path),
    timeoutMs: remainingCleanupMs(deadline),
  });
  if (result.exitCode !== 0 || result.timedOut) throw new Error('Temporary workspace directory removal could not be completed.');
  throwIfCleanupAborted(signal);
}

function remainingCleanupMs(deadline: number): number {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw cleanupTimeoutError();
  return Math.max(1, Math.ceil(remaining));
}

function throwIfCleanupAborted(signal: AbortSignal): void {
  if (signal.aborted) throw cleanupTimeoutError();
}

function cleanupTimeoutError(): Error {
  return new Error('Workspace cleanup timed out.');
}

async function assertGeneratedOwnership(ownership: GeneratedOwnership): Promise<void> {
  const directoryStatus = await lstat(ownership.dir);
  if (directoryStatus.isSymbolicLink() || !directoryStatus.isDirectory()) {
    throw new Error('Generated workspace realpath ownership check failed: directory is a symlink.');
  }
  const currentRealDir = await realpath(ownership.dir);
  if (currentRealDir !== ownership.realDir || !isWithin(await realpath(ownership.checkoutDir), currentRealDir)) {
    throw new Error('Generated workspace realpath ownership check failed.');
  }
  const markerStatus = await lstat(ownership.markerPath);
  if (markerStatus.isSymbolicLink() || !markerStatus.isFile()) throw new Error('Generated workspace owner marker is invalid.');
  if (await readFile(ownership.markerPath, 'utf8') !== ownership.identity) {
    throw new Error('Generated workspace owner identity does not match.');
  }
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
