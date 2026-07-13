import { realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import { createDiagnosticSanitizer } from '../runtime/diagnosticSanitizer.js';
import { spawnOwnedProcessTree, terminateOwnedProcessTree } from '../runtime/childProcessTree.js';

const INVALID_COMMAND_TEXT = /[\0\r\n]/;
const SECRET_ENV_KEY = /secret|token|key|auth|cookie|password/i;
const TRUNCATION_MARKER = '…[truncated]';
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_GRACE_MS = 500;

export interface CommandSpec {
  bin: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut?: boolean;
}

export type CommandRunner = (spec: CommandSpec) => Promise<CommandResult>;

export interface CommandRunnerOptions {
  approvedRoots: string[];
  maxOutputBytes?: number;
  diagnosticEnv?: Record<string, string | undefined>;
}

/**
 * Runs argv-only commands in an owned POSIX process group. The process-tree
 * helper intentionally rejects Windows until an equivalent Job Object based
 * descendant-termination implementation is available. Cwd is realpath-checked,
 * but Node spawn accepts a path string, so a concurrent cwd symlink swap remains
 * a platform-level TOCTOU risk; remote workspaces mitigate it with unique roots.
 */
export function createCommandRunner(options: CommandRunnerOptions): CommandRunner {
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes <= Buffer.byteLength(TRUNCATION_MARKER)) {
    throw new Error('maxOutputBytes must be a positive safe integer larger than the truncation marker.');
  }
  if (options.approvedRoots.length === 0) throw new Error('At least one approved root is required.');
  const approvedRootsPromise = Promise.all(options.approvedRoots.map((root) => realpath(resolve(root))));

  return async (spec): Promise<CommandResult> => {
    validateCommandSpec(spec);
    const approvedRoots = await approvedRootsPromise;
    const cwd = await realpath(resolve(spec.cwd));
    if (!approvedRoots.some((root) => isWithin(root, cwd))) {
      throw new Error(`Command cwd is outside approved roots: ${cwd}`);
    }

    const effectiveEnv: NodeJS.ProcessEnv = { ...process.env, ...spec.env };
    const diagnosticEnv = mergeDiagnosticEnvironments(effectiveEnv, options.diagnosticEnv);
    const longestSecretBytes = Object.entries(diagnosticEnv).reduce((longest, [key, value]) => {
      return SECRET_ENV_KEY.test(key) && value ? Math.max(longest, Buffer.byteLength(value, 'utf8')) : longest;
    }, 0);
    const retainedBytes = maxOutputBytes + longestSecretBytes + 4_096;
    const stdout = new Utf8TailBuffer(retainedBytes);
    const stderr = new Utf8TailBuffer(retainedBytes);
    const diagnosticMaxChars = Math.min(Number.MAX_SAFE_INTEGER, Math.max(maxOutputBytes * 4, 4_096));
    const sanitizer = createDiagnosticSanitizer(diagnosticEnv, diagnosticMaxChars);
    const startedAt = Date.now();
    const deadline = spec.timeoutMs === undefined ? undefined : startedAt + spec.timeoutMs;
    if (spec.signal?.aborted) throw commandAbortError();
    const child = spawnOwnedProcessTree(spec.bin, spec.args, { cwd, env: effectiveEnv });
    child.stdout.on('data', (chunk: Buffer) => stdout.append(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.append(chunk));
    child.stdin.end();

    return new Promise<CommandResult>((resolveResult, rejectResult) => {
      let settled = false;
      let timedOut = false;
      let aborted = false;
      let spawnError: Error | undefined;
      let termination: Promise<void> | undefined;
      const beginTimeout = (): Promise<void> => {
        timedOut = true;
        termination ??= terminateOwnedProcessTree(child, DEFAULT_TIMEOUT_GRACE_MS);
        return termination;
      };
      const beginAbort = (): Promise<void> => {
        aborted = true;
        termination ??= terminateOwnedProcessTree(child, DEFAULT_TIMEOUT_GRACE_MS);
        return termination;
      };
      const onAbort = (): void => {
        void beginAbort().catch((error: unknown) => {
          if (settled) return;
          settled = true;
          rejectResult(new Error(sanitizer.sanitize(`Unable to terminate ${spec.bin}: ${error instanceof Error ? error.message : String(error)}`)));
        });
      };
      spec.signal?.addEventListener('abort', onAbort, { once: true });
      const timer = spec.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            void beginTimeout().catch((error: unknown) => {
              if (settled) return;
              settled = true;
              rejectResult(new Error(sanitizer.sanitize(`Unable to terminate ${spec.bin}: ${error instanceof Error ? error.message : String(error)}`)));
            });
          }, spec.timeoutMs);

      child.once('error', (error) => {
        spawnError = error;
      });
      child.once('close', (code) => {
        void (async () => {
          if (timer) clearTimeout(timer);
          if (deadline !== undefined && Date.now() >= deadline) await beginTimeout();
          else if (termination) await termination;
          else await terminateOwnedProcessTree(child, DEFAULT_TIMEOUT_GRACE_MS);
          const durationMs = Date.now() - startedAt;
          spec.signal?.removeEventListener('abort', onAbort);
          if (settled) return;
          settled = true;
          if (aborted) {
            rejectResult(commandAbortError());
            return;
          }
          if (spawnError) {
            rejectResult(new Error(sanitizer.sanitize(`Unable to spawn ${spec.bin}: ${spawnError.message}`)));
            return;
          }
          resolveResult({
            exitCode: code ?? -1,
            stdout: boundedSanitizedTail(stdout.text(), stdout.truncated, sanitizer.sanitizeTail, maxOutputBytes),
            stderr: boundedSanitizedTail(stderr.text(), stderr.truncated, sanitizer.sanitizeTail, maxOutputBytes),
            durationMs,
            ...(timedOut ? { timedOut: true } : {}),
          });
        })().catch((error: unknown) => {
          spec.signal?.removeEventListener('abort', onAbort);
          if (settled) return;
          settled = true;
          rejectResult(new Error(sanitizer.sanitize(`Unable to terminate ${spec.bin}: ${error instanceof Error ? error.message : String(error)}`)));
        });
      });
    });
  };
}

function commandAbortError(): Error {
  return new Error('Command execution aborted.');
}

function mergeDiagnosticEnvironments(
  effectiveEnv: NodeJS.ProcessEnv,
  additionalEnv: Record<string, string | undefined> | undefined,
): Record<string, string | undefined> {
  const diagnosticEnv: Record<string, string | undefined> = { ...effectiveEnv };
  Object.entries(additionalEnv ?? {}).forEach(([key, value], index) => {
    diagnosticEnv[`DIAGNOSTIC_${index}_${key}`] = value;
  });
  return diagnosticEnv;
}

function validateCommandSpec(spec: CommandSpec): void {
  if (!spec || typeof spec !== 'object') throw new Error('Command spec must be an object.');
  if (typeof spec.bin !== 'string') throw new Error('Command bin must be a string.');
  validateText(spec.bin, 'Command bin');
  if (!spec.bin) throw new Error('Command bin must not be empty.');
  if (!Array.isArray(spec.args)) throw new Error('Command args must be an array.');
  spec.args.forEach((arg, index) => {
    if (typeof arg !== 'string') throw new Error(`Command argument ${index} must be a string.`);
    validateText(arg, `Command arg ${index}`);
  });
  if (typeof spec.cwd !== 'string' || !spec.cwd) throw new Error('Command cwd must be a non-empty string.');
  validateText(spec.cwd, 'Command cwd');
  if (spec.env !== undefined && (typeof spec.env !== 'object' || spec.env === null || Array.isArray(spec.env))) {
    throw new Error('Command env must be an object.');
  }
  for (const [key, value] of Object.entries(spec.env ?? {})) {
    if (!key || key.includes('=')) throw new Error('Environment name must be non-empty and must not contain =.');
    if (typeof value !== 'string') throw new Error(`Environment value for ${key} must be a string.`);
    validateText(key, 'Environment name');
    validateText(value, `Environment value for ${key}`);
  }
  if (spec.timeoutMs !== undefined && (!Number.isSafeInteger(spec.timeoutMs) || spec.timeoutMs <= 0)) {
    throw new Error('Command timeoutMs must be a positive safe integer.');
  }
}

function validateText(value: string, label: string): void {
  if (!INVALID_COMMAND_TEXT.test(value)) return;
  if (value.includes('\0')) throw new Error(`${label} must not contain a NUL byte.`);
  throw new Error(`${label} must not contain a newline.`);
}

function isWithin(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return path === '' || (!path.startsWith('..') && !isAbsolute(path));
}

class Utf8TailBuffer {
  private buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  truncated = false;

  constructor(private readonly maxBytes: number) {}

  append(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    if (this.buffer.length <= this.maxBytes) return;
    this.truncated = true;
    this.buffer = safeUtf8TailBuffer(this.buffer, this.maxBytes);
  }

  text(): string {
    return this.buffer.toString('utf8');
  }
}

function boundedSanitizedTail(
  raw: string,
  wasTruncated: boolean,
  sanitizeTail: (value: unknown) => string,
  maxBytes: number,
): string {
  const sanitized = sanitizeTail(raw);
  const marker = wasTruncated || Buffer.byteLength(sanitized, 'utf8') > maxBytes ? TRUNCATION_MARKER : '';
  const available = Math.max(0, maxBytes - Buffer.byteLength(marker, 'utf8'));
  return `${marker}${utf8Tail(sanitized, available)}`;
}

function safeUtf8TailBuffer(value: Buffer, maxBytes: number): Buffer {
  let start = Math.max(0, value.length - maxBytes);
  while (start < value.length && ((value[start] as number) & 0xc0) === 0x80) start += 1;
  return value.subarray(start);
}

function utf8Tail(value: string, maxBytes: number): string {
  let bytes = 0;
  const characters: string[] = [];
  for (const character of Array.from(value).reverse()) {
    const size = Buffer.byteLength(character, 'utf8');
    if (bytes + size > maxBytes) break;
    characters.push(character);
    bytes += size;
  }
  return characters.reverse().join('');
}
