import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { LlmConfig, LlmMode } from './types.js';

export interface LoadLlmConfigOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  mode?: LlmMode;
}

export async function loadLlmConfig(options: LoadLlmConfigOptions = {}): Promise<LlmConfig> {
  const cwd = options.cwd ?? process.cwd();
  const fileEnv = await readDotEnvLocal(cwd);
  const env = { ...fileEnv, ...(options.env ?? process.env) };
  const mode = normalizeMode(options.mode ?? env.LLM_MODE ?? 'auto');
  const explicitlyDisabled = parseBoolean(env.LLM_ENABLED) === false || mode === 'off';
  const provider = normalizeProvider(env.LLM_PROVIDER);
  const command = env.CODEAGENT_COMMAND;
  const apiKey = firstDefined(env.DEEPSEEK_API_KEY, env.LLM_API_KEY, env.OPENAI_API_KEY);
  const enabled = !explicitlyDisabled && (provider === 'codeagent' ? Boolean(command) : Boolean(apiKey));

  return {
    provider,
    enabled,
    required: mode === 'required',
    baseUrl: firstDefined(env.LLM_BASE_URL, env.DEEPSEEK_BASE_URL, env.OPENAI_BASE_URL) ?? defaultBaseUrl(provider),
    apiKey: enabled ? apiKey : undefined,
    model: firstDefined(env.LLM_MODEL, env.DEEPSEEK_MODEL, env.OPENAI_MODEL) ?? defaultModel(provider),
    timeoutMs: parsePositiveInt(env.LLM_TIMEOUT_MS) ?? 120_000,
    command,
  };
}

async function readDotEnvLocal(cwd: string): Promise<Record<string, string>> {
  try {
    return parseDotEnv(await readFile(join(cwd, '.env.local'), 'utf-8'));
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return {};
    throw error;
  }
}

function parseDotEnv(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const separator = trimmed.indexOf('=');
    if (separator <= 0) continue;
    const key = trimmed.slice(0, separator).trim();
    const rawValue = trimmed.slice(separator + 1).trim();
    result[key] = unquote(rawValue);
  }
  return result;
}

function unquote(value: string): string {
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    return value.slice(1, -1);
  }
  return value;
}

function normalizeMode(value: string): LlmMode {
  if (value === 'off' || value === 'required') return value;
  return 'auto';
}

function normalizeProvider(value: string | undefined): LlmConfig['provider'] {
  if (value === 'openai-compatible' || value === 'codeagent') return value;
  return 'deepseek';
}

function defaultBaseUrl(provider: LlmConfig['provider']): string | undefined {
  if (provider === 'codeagent') return undefined;
  return 'https://api.deepseek.com';
}

function defaultModel(provider: LlmConfig['provider']): string | undefined {
  if (provider === 'codeagent') return undefined;
  return 'deepseek-v4-pro';
}

function parseBoolean(value: string | undefined): boolean | undefined {
  if (!value) return undefined;
  if (['0', 'false', 'off', 'no'].includes(value.toLowerCase())) return false;
  if (['1', 'true', 'on', 'yes'].includes(value.toLowerCase())) return true;
  return undefined;
}

function parsePositiveInt(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function firstDefined(...values: Array<string | undefined>): string | undefined {
  return values.find((value) => value !== undefined && value !== '');
}
