export class OperationControl {
  readonly interrupted: Promise<never>;
  private rejectInterruption!: (error: Error) => void;
  private timer?: NodeJS.Timeout;
  private terminalError?: Error;

  constructor(timeoutMs: number, timeoutError: Error) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error('Operation timeoutMs must be positive.');
    this.interrupted = new Promise<never>((_, reject) => {
      this.rejectInterruption = reject;
    });
    void this.interrupted.catch(() => undefined);
    this.timer = setTimeout(() => this.interrupt(timeoutError), timeoutMs);
  }

  get error(): Error | undefined {
    return this.terminalError;
  }

  interrupt(error: Error): boolean {
    if (this.terminalError) return false;
    this.terminalError = error;
    this.rejectInterruption(error);
    return true;
  }

  async race<T>(operation: Promise<T>): Promise<T> {
    const outcome = await Promise.race([operation, this.interrupted]);
    if (this.terminalError) throw this.terminalError;
    return outcome;
  }

  finish(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }
}
