import * as acp from '@agentclientprotocol/sdk';
import type { AgentEvent } from './agentRuntime.js';
import { BoundedAgentEvents } from './boundedEvents.js';
import { createDiagnosticSanitizer } from './diagnosticSanitizer.js';

export class CodeBuddyAcpRuntimeError extends Error {
  readonly events: readonly AgentEvent[];

  constructor(message: string, events: readonly AgentEvent[], options?: ErrorOptions) {
    super(message, options);
    this.name = 'CodeBuddyAcpRuntimeError';
    this.events = Object.freeze([...events]);
  }
}

export class RuntimeDiagnostics {
  private readonly sanitizer;
  private readonly stderrSanitizer;

  constructor(
    env: Record<string, string | undefined>,
    private readonly stderrTail: () => string,
  ) {
    this.sanitizer = createDiagnosticSanitizer(env);
    this.stderrSanitizer = createDiagnosticSanitizer(env, 512);
  }

  safe(value: unknown): string {
    return this.sanitizer.sanitize(value);
  }

  failure(scope: string, cause: unknown, events: BoundedAgentEvents): CodeBuddyAcpRuntimeError {
    const safeCause = this.sanitizer.sanitize(rawErrorMessage(cause));
    const rawStderr = this.stderrTail();
    const safeStderr = rawStderr ? this.stderrSanitizer.sanitizeTail(rawStderr) : '';
    const message = this.sanitizer.sanitize(
      `${this.sanitizer.sanitize(scope)}: ${safeCause}${safeStderr ? `. stderr: ${safeStderr}` : ''}`,
    );
    events.push({ type: 'error', message, at: new Date().toISOString() });
    return new CodeBuddyAcpRuntimeError(message, events.snapshot(), { cause: new Error(safeCause) });
  }
}

export function rawErrorMessage(error: unknown): string {
  if (error instanceof acp.RequestError) {
    const details = requestErrorDetails(error.data);
    return details ? `${error.message}: ${details}` : error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

function requestErrorDetails(data: unknown): string | undefined {
  if (!data || typeof data !== 'object' || !('details' in data)) return undefined;
  return typeof data.details === 'string' ? data.details : undefined;
}
