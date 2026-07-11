import { createJsonLlmClient as createDefaultJsonLlmClient } from '../llm/factory.js';
import type { JsonLlmClient, LlmConfig } from '../llm/types.js';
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
  diagnosticEnv?: Record<string, string | undefined>;
  diagnosticSecrets?: string[];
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
        required: config.required,
        ...(inputs.env ? { env: { ...inputs.env } } : {}),
        ...inputs.acpLimits,
      });
    }
    case 'openai-compatible': {
      if (inputs.llmConfig?.provider === 'codeagent') {
        throw new Error('OpenAI-compatible runtime does not support codeagent provider.');
      }
      const effectiveLlmConfig = inputs.llmConfig
        ? { ...inputs.llmConfig, required: config.required, timeoutMs: config.timeoutMs }
        : undefined;
      let client = inputs.llmClient;
      if (!client) {
        if (!effectiveLlmConfig) {
          throw new Error('OpenAI-compatible runtime requires resolved LLM configuration or an injected JSON LLM client.');
        }
        const createClient = dependencies.createJsonLlmClient ?? createDefaultJsonLlmClient;
        client = createClient(effectiveLlmConfig);
      }
      if (!client.enabled) {
        throw new Error('OpenAI-compatible runtime requires an enabled JSON LLM client.');
      }
      const explicitSecrets = Object.fromEntries(
        (inputs.diagnosticSecrets ?? []).map((secret, index) => [`DIAGNOSTIC_SECRET_${index}`, secret]),
      );
      return new OpenAiRuntime(client, {
        diagnosticEnv: {
          ...inputs.diagnosticEnv,
          ...explicitSecrets,
          ...(effectiveLlmConfig?.apiKey ? { LLM_API_KEY: effectiveLlmConfig.apiKey } : {}),
        },
        required: config.required,
        timeoutMs: config.timeoutMs,
      });
    }
    case 'disabled':
      return new DisabledRuntime();
    default:
      return assertNever(config.mode);
  }
}

function assertNever(value: never): never {
  throw new Error(`Unsupported agent runtime mode: ${String(value)}`);
}
