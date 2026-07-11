import type { z } from 'zod';
import type {
  AgentCapabilities,
  AgentRuntime,
  StructuredTurnInput,
  StructuredTurnResult,
} from './agentRuntime.js';
import { createDiagnosticSanitizer } from './diagnosticSanitizer.js';

const DISABLED_CAPABILITIES: AgentCapabilities = Object.freeze({
  loadSession: false,
  prompt: false,
});
const DIAGNOSTICS = createDiagnosticSanitizer({});

export class DisabledRuntime implements AgentRuntime {
  readonly kind = 'disabled' as const;
  readonly required = false;

  async connect(): Promise<AgentCapabilities> {
    return DISABLED_CAPABILITIES;
  }

  async generateStructured<T extends z.ZodTypeAny>(
    input: StructuredTurnInput<T>,
  ): Promise<StructuredTurnResult<z.infer<T>>> {
    throw new Error(DIAGNOSTICS.sanitize(`Agent runtime is disabled for task ${input.task}`));
  }

  async cancel(_reason: string): Promise<void> {}

  async dispose(): Promise<void> {}
}
