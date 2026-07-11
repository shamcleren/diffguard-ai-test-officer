import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { boundedNdJsonInput } from './boundedStreams.js';
import { spawnOwnedProcessTree, terminateOwnedProcessTree } from './childProcessTree.js';

const STDERR_TAIL_LIMIT = 8_192;

export interface AcpChildExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
}

export interface AcpChildProcessConfig {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  maxLineBytes: number;
}

export class AcpChildProcess {
  readonly child: ChildProcessWithoutNullStreams;
  readonly input: ReadableStream<Uint8Array>;
  readonly exited: Promise<AcpChildExit>;
  private resolveExit!: (exit: AcpChildExit) => void;
  private readonly stderrDecoder = new StringDecoder('utf8');
  private stderrTail = '';
  private _exit?: AcpChildExit;
  private _transportError?: Error;

  constructor(config: AcpChildProcessConfig) {
    this.child = spawnOwnedProcessTree(config.command, config.args, { cwd: config.cwd, env: config.env });
    this.exited = new Promise((resolveExit) => {
      this.resolveExit = resolveExit;
    });
    const rawInput = Readable.toWeb(this.child.stdout) as ReadableStream<Uint8Array>;
    this.input = boundedNdJsonInput(rawInput, config.maxLineBytes, (error) => {
      this._transportError = error;
    });
    this.child.stderr.on('data', this.onStderr);
    this.child.once('error', this.onError);
    this.child.once('close', this.onClose);
  }

  get exit(): AcpChildExit | undefined {
    return this._exit;
  }

  get transportError(): Error | undefined {
    return this._transportError;
  }

  get rawStderrTail(): string {
    return this.stderrTail;
  }

  raceExit<T>(operation: Promise<T>): Promise<T> {
    return Promise.race([
      operation,
      this.exited.then<never>((exit) => {
        throw childExitError(exit);
      }),
    ]);
  }

  async waitForExitObservation(timeoutMs: number): Promise<void> {
    if (this._exit) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.exited,
        new Promise<void>((resolveBound) => {
          timer = setTimeout(resolveBound, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async terminate(graceMs: number): Promise<void> {
    try {
      if (this._exit?.error && !this.child.pid) return;
      await terminateOwnedProcessTree(this.child, graceMs);
    } finally {
      this.child.stderr.off('data', this.onStderr);
      this.child.off('error', this.onError);
      this.child.off('close', this.onClose);
    }
  }

  private readonly onStderr = (chunk: Buffer | string): void => {
    const text = typeof chunk === 'string' ? chunk : this.stderrDecoder.write(chunk);
    if (text) this.stderrTail = `${this.stderrTail}${text}`.slice(-STDERR_TAIL_LIMIT);
  };

  private readonly onError = (error: Error): void => {
    this.recordExit({ code: null, signal: null, error });
  };

  private readonly onClose = (code: number | null, signal: NodeJS.Signals | null): void => {
    const finalStderr = this.stderrDecoder.end();
    if (finalStderr) this.stderrTail = `${this.stderrTail}${finalStderr}`.slice(-STDERR_TAIL_LIMIT);
    this.recordExit({ code, signal });
  };

  private recordExit(exit: AcpChildExit): void {
    if (this._exit) return;
    this._exit = exit;
    this.resolveExit(exit);
  }
}

export function childExitError(exit: AcpChildExit): Error {
  if (exit.error) return new Error(`CodeBuddy ACP process failed to start: ${exit.error.message}`);
  if (exit.signal) return new Error(`CodeBuddy ACP process exited from signal ${exit.signal}`);
  return new Error(`CodeBuddy ACP process exited with code ${exit.code ?? 'unknown'}`);
}
