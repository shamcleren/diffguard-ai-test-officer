import type { z } from 'zod';
import type {
  AgentCapabilities,
  AgentRuntime,
  StructuredTurnInput,
  StructuredTurnResult,
} from './agentRuntime.js';

const DISABLED_CAPABILITIES: AgentCapabilities = {
  loadSession: false,
  prompt: false,
};

export class DisabledRuntime implements AgentRuntime {
  readonly kind = 'disabled' as const;

  async connect(): Promise<AgentCapabilities> {
    return DISABLED_CAPABILITIES;
  }

  async generateStructured<T extends z.ZodTypeAny>(
    input: StructuredTurnInput<T>,
  ): Promise<StructuredTurnResult<z.infer<T>>> {
    throw new Error(`Agent runtime is disabled for task ${input.task}`);
  }

  async cancel(_reason: string): Promise<void> {}

  async dispose(): Promise<void> {}
}
