import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

export const POSIX_PROCESS_GROUP_REQUIRED = 'CodeBuddy ACP stdio runtime currently requires POSIX process-group support';

export interface OwnedProcessOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export function spawnOwnedProcessTree(
  command: string,
  args: string[],
  options: OwnedProcessOptions,
): ChildProcessWithoutNullStreams {
  assertPosixProcessGroupSupport();
  return spawn(command, args, {
    ...options,
    detached: true,
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

export async function terminateOwnedProcessTree(
  child: ChildProcessWithoutNullStreams,
  graceMs: number,
): Promise<void> {
  assertPosixProcessGroupSupport();
  if (!Number.isSafeInteger(graceMs) || graceMs <= 0) throw new Error('Process-tree graceMs must be positive.');
  const pid = child.pid;
  if (!pid) {
    if (isClosed(child)) return;
    throw new Error('Owned process has no PID and has not closed.');
  }

  signalProcessGroup(pid, 'SIGTERM', isClosed(child));
  if (!await waitForTreeExit(child, pid, graceMs)) signalProcessGroup(pid, 'SIGKILL', isClosed(child));
  if (!await waitForTreeExit(child, pid, graceMs)) {
    throw new Error(`Owned process tree ${pid} did not terminate within ${graceMs * 2}ms.`);
  }
}

export function assertPosixProcessGroupSupport(platform: NodeJS.Platform = process.platform): void {
  if (platform === 'win32') throw new Error(POSIX_PROCESS_GROUP_REQUIRED);
}

function signalProcessGroup(pid: number, signal: NodeJS.Signals, childClosed: boolean): void {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EPERM' && !childClosed) {
      try {
        process.kill(pid, signal);
      } catch (directError) {
        if ((directError as NodeJS.ErrnoException).code !== 'ESRCH') throw directError;
      }
      return;
    }
    if (code !== 'ESRCH' && code !== 'EPERM') throw error;
  }
}

async function waitForTreeExit(
  child: ChildProcessWithoutNullStreams,
  pid: number,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (isClosed(child) && !isProcessTreeAlive(pid, true)) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return isClosed(child) && !isProcessTreeAlive(pid, true);
}

function isProcessTreeAlive(pid: number, childClosed: boolean): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== 'ESRCH' && !(code === 'EPERM' && childClosed);
  }
}

function isClosed(child: ChildProcessWithoutNullStreams): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}
