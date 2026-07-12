import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';

export interface SafeFileStat {
  dev: bigint;
  ino: bigint;
  size: bigint;
  isFile(): boolean;
  isSymbolicLink(): boolean;
}

export interface SafeFileHandle {
  stat(): Promise<SafeFileStat>;
  read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
  close(): Promise<void>;
}

export interface SafeFileSystem {
  lstat(path: string): Promise<SafeFileStat>;
  realpath(path: string): Promise<string>;
  open(path: string, flags: number): Promise<SafeFileHandle>;
}

export type SafeFileReadFailure = 'identity-changed' | 'not-regular' | 'outside-root' | 'symbolic-link' | 'too-large';

export class SafeFileReadError extends Error {
  constructor(readonly reason: SafeFileReadFailure, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SafeFileReadError';
  }
}

export interface ReadBoundedRegularFileOptions {
  path: string;
  maxBytes: number;
  approvedRoot?: string;
  fs?: SafeFileSystem;
}

export function createNodeFileSystem(): SafeFileSystem {
  return {
    lstat: (path) => lstat(path, { bigint: true }),
    realpath,
    async open(path, flags) {
      const handle = await open(path, flags);
      return {
        stat: () => handle.stat({ bigint: true }),
        async read(buffer, offset, length, position) {
          const result = await handle.read(buffer, offset, length, position);
          return { bytesRead: result.bytesRead };
        },
        close: () => handle.close(),
      };
    },
  };
}

const nodeFileSystem = createNodeFileSystem();

/**
 * Reads a regular file through one owned descriptor and verifies the path identity
 * before and after the read. This narrows parent-symlink swaps on POSIX, but Node
 * has no openat-style directory handle: a same-user concurrent ancestor swap or
 * same-inode write remains a residual race. PR workspaces are expected to remain
 * immutable while scanning.
 */
export async function readBoundedRegularFile(options: ReadBoundedRegularFileOptions): Promise<{
  text: string;
  bytesRead: number;
  realPath: string;
}> {
  if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 0) {
    throw new Error('Safe file maxBytes must be a non-negative safe integer.');
  }
  const fs = options.fs ?? nodeFileSystem;
  const before = await fs.lstat(options.path);
  assertRegularPath(before);
  const realPath = await fs.realpath(options.path);
  assertApprovedRoot(options.approvedRoot, realPath);

  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const handle = await fs.open(realPath, flags);
  try {
    const opened = await handle.stat();
    if (!opened.isFile()) throw new SafeFileReadError('not-regular', 'Safe file path must be a regular file.');
    assertSameIdentity(before, opened);
    if (opened.size > BigInt(options.maxBytes)) throw tooLarge(options.maxBytes);

    const buffer = Buffer.alloc(options.maxBytes + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!Number.isSafeInteger(bytesRead) || bytesRead < 0 || bytesRead > buffer.length - offset) {
        throw new Error('Safe file reader returned an invalid byte count.');
      }
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > options.maxBytes) throw tooLarge(options.maxBytes);

    let afterRealPath: string;
    let after: SafeFileStat;
    try {
      afterRealPath = await fs.realpath(options.path);
      after = await fs.lstat(options.path);
    } catch (error) {
      throw new SafeFileReadError('identity-changed', 'Safe file path identity changed during reading.', { cause: error });
    }
    assertApprovedRoot(options.approvedRoot, afterRealPath);
    assertRegularPath(after);
    if (afterRealPath !== realPath) throw identityChanged();
    assertSameIdentity(opened, after);

    return { text: buffer.subarray(0, offset).toString('utf8'), bytesRead: offset, realPath };
  } finally {
    await handle.close();
  }
}

function assertRegularPath(stat: SafeFileStat): void {
  if (stat.isSymbolicLink()) throw new SafeFileReadError('symbolic-link', 'Safe file path must not be a symbolic link.');
  if (!stat.isFile()) throw new SafeFileReadError('not-regular', 'Safe file path must be a regular file.');
}

function assertSameIdentity(left: SafeFileStat, right: SafeFileStat): void {
  if (left.dev !== right.dev || left.ino !== right.ino) throw identityChanged();
}

function identityChanged(): SafeFileReadError {
  return new SafeFileReadError('identity-changed', 'Safe file path identity changed during reading.');
}

function tooLarge(maxBytes: number): SafeFileReadError {
  return new SafeFileReadError('too-large', `Safe file exceeds ${maxBytes} bytes.`);
}

function assertApprovedRoot(approvedRoot: string | undefined, candidate: string): void {
  if (!approvedRoot) return;
  const child = relative(approvedRoot, candidate);
  if (child === '..' || child.startsWith(`..${sep}`) || isAbsolute(child)) {
    throw new SafeFileReadError('outside-root', 'Safe file path is outside the approved root.');
  }
}
