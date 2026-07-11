import type { z } from 'zod';
import { createJsonLlmClient as createDefaultJsonLlmClient } from '../llm/factory.js';
import type { GenerateJsonInput, JsonLlmClient, LlmConfig } from '../llm/types.js';
import type { AgentRuntime } from './agentRuntime.js';
import { CodeBuddyAcpRuntime } from './codeBuddyAcpRuntime.js';
import type { CodeBuddyAcpRuntimeConfig } from './codeBuddyAcpConfig.js';
import { DisabledRuntime } from './disabledRuntime.js';
import { OpenAiRuntime } from './openAiRuntime.js';
import type { RuntimeConfig } from './runtimeConfig.js';

type AcpLimits = Partial<Pick<CodeBuddyAcpRuntimeConfig,
  | 'maxStructuredOutputBytes'
  | 'maxAcpLineBytes'
  | 'maxEventCount'
  | 'maxEventBytes'>>;

export interface AgentRuntimeFactoryInputs {
  llmConfig?: LlmConfig;
  llmClient?: JsonLlmClient;
  env?: Record<string, string | undefined>;
  acpLimits?: AcpLimits;
}

export interface AgentRuntimeFactoryDependencies {
  createCodeBuddyRuntime?: (config: CodeBuddyAcpRuntimeConfig) => AgentRuntime;
  createJsonLlmClient?: (config: LlmConfig) => JsonLlmClient;
}

export function createAgentRuntime(
  config: RuntimeConfig,
  inputs: AgentRuntimeFactoryInputs = {},
  dependencies: AgentRuntimeFactoryDependencies = {},
): AgentRuntime {
  switch (config.mode) {
    case 'codebuddy-acp': {
      if (!config.codebuddy) {
        throw new Error('CodeBuddy ACP runtime requires resolved codebuddy configuration.');
      }
      const createRuntime = dependencies.createCodeBuddyRuntime
        ?? ((runtimeConfig: CodeBuddyAcpRuntimeConfig) => new CodeBuddyAcpRuntime(runtimeConfig));
      return createRuntime({
        command: config.codebuddy.command,
        args: [...config.codebuddy.args],
        cwd: config.cwd,
        timeoutMs: config.timeoutMs,
        ...(inputs.env ? { env: { ...inputs.env } } : {}),
        ...inputs.acpLimits,
      });
    }
    case 'openai-compatible': {
      if (!inputs.llmConfig) {
        throw new Error('OpenAI-compatible runtime requires resolved LLM configuration.');
      }
      const client = inputs.llmClient
        ?? (dependencies.createJsonLlmClient ?? createDefaultJsonLlmClient)(inputs.llmConfig);
      if (!client.enabled) {
        throw new Error('OpenAI-compatible runtime requires an enabled JSON LLM client.');
      }
      return new OpenAiRuntime(client, {
        diagnosticEnv: {
          ...inputs.env,
          LLM_API_KEY: inputs.llmConfig.apiKey,
        },
      });
    }
    case 'disabled':
      return new DisabledRuntime();
    default:
      return assertNever(config.mode);
  }
}

export function asJsonLlmClient(
  runtime: AgentRuntime,
  options: { required: boolean },
): JsonLlmClient {
  return {
    enabled: runtime.kind !== 'disabled',
    required: options.required,
    async generateJson<TSchema extends z.ZodTypeAny>(
      input: GenerateJsonInput<TSchema>,
    ): Promise<z.infer<TSchema> | undefined> {
      return (await runtime.generateStructured(input)).value;
    },
  };
}

function assertNever(value: never): never {
  throw new Error(`Unsupported agent runtime mode: ${String(value)}`);
}
