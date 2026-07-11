import type { z } from 'zod';
import type { AgentRuntime } from '../runtime/agentRuntime.js';
import type { GenerateJsonInput, JsonLlmClient } from './types.js';

export function asJsonLlmClient(runtime: AgentRuntime): JsonLlmClient {
  return {
    enabled: runtime.kind !== 'disabled',
    required: runtime.required,
    async generateJson<TSchema extends z.ZodTypeAny>(
      input: GenerateJsonInput<TSchema>,
    ): Promise<z.infer<TSchema> | undefined> {
      return generateWithAbort(runtime, input);
    },
  };
}

const ABORT_MESSAGE = 'Agent runtime request aborted.';
const CANCEL_REASON = 'compatibility adapter request aborted';

async function generateWithAbort<TSchema extends z.ZodTypeAny>(
  runtime: AgentRuntime,
  input: GenerateJsonInput<TSchema>,
): Promise<z.infer<TSchema>> {
  const signal = input.signal;
  if (signal?.aborted) throw new Error(ABORT_MESSAGE);
  if (!signal) return (await runtime.generateStructured(input)).value;

  let rejectAbort!: (error: Error) => void;
  let aborted = false;
  const abort = new Promise<never>((_resolve, reject) => { rejectAbort = reject; });
  const onAbort = () => {
    if (aborted) return;
    aborted = true;
    void Promise.resolve().then(() => runtime.cancel(CANCEL_REASON)).catch(() => undefined);
    rejectAbort(new Error(ABORT_MESSAGE));
  };
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted) onAbort();

  try {
    const generation = Promise.resolve()
      .then(() => runtime.generateStructured(input))
      .then((turn) => turn.value);
    return await Promise.race([generation, abort]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}
