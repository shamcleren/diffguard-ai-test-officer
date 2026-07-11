import * as acp from '@agentclientprotocol/sdk';

export async function closeAcpSession(
  agent: acp.ClientContext,
  sessionId: string,
  timeoutMs: number,
): Promise<unknown | undefined> {
  const controller = new AbortController();
  try {
    await settleWithin(agent.request(acp.methods.agent.session.close, { sessionId }, {
      cancellationSignal: controller.signal,
    }), timeoutMs, () => controller.abort(new Error('session close deadline exceeded')));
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
    await settleWithin(agent.notify(acp.methods.agent.session.cancel, { sessionId }), timeoutMs);
    return undefined;
  } catch (error) {
    return error;
  }
}

async function settleWithin(
  operation: Promise<unknown>,
  timeoutMs: number,
  onTimeout?: () => void,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      operation,
      new Promise<void>((resolveBound) => {
        timer = setTimeout(() => {
          onTimeout?.();
          resolveBound();
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
