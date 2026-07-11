import * as acp from '@agentclientprotocol/sdk';

export class AcpSessionRpcTimeoutError extends Error {
  constructor(
    readonly operation: string,
    readonly timeoutMs: number,
  ) {
    super(`${operation} timed out after ${timeoutMs}ms`);
    this.name = 'AcpSessionRpcTimeoutError';
  }
}

export async function closeAcpSession(
  agent: acp.ClientContext,
  sessionId: string,
  timeoutMs: number,
): Promise<unknown | undefined> {
  const controller = new AbortController();
  try {
    await settleWithin(agent.request(acp.methods.agent.session.close, { sessionId }, {
      cancellationSignal: controller.signal,
    }), timeoutMs, `ACP session close ${sessionId}`, () => controller.abort(new Error('session close deadline exceeded')));
    return undefined;
  } catch (error) {
    return error;
  }
}

export async function cancelAcpSession(
  agent: acp.ClientContext,
  sessionId: string,
  timeoutMs: number,
): Promise<unknown | undefined> {
  try {
    await settleWithin(
      agent.notify(acp.methods.agent.session.cancel, { sessionId }),
      timeoutMs,
      `ACP session cancel ${sessionId}`,
    );
    return undefined;
  } catch (error) {
    return error;
  }
}

export async function settleWithin(
  operation: Promise<unknown>,
  timeoutMs: number,
  operationName: string,
  onTimeout?: () => void,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      operation,
      new Promise<never>((_, rejectTimeout) => {
        timer = setTimeout(() => {
          onTimeout?.();
          rejectTimeout(new AcpSessionRpcTimeoutError(operationName, timeoutMs));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
