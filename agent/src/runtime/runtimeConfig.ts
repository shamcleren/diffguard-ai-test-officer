import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { delimiter, extname, isAbsolute, resolve, sep } from 'node:path';
import type { AgentRuntimeKind } from './agentRuntime.js';

const DEFAULT_RUNTIME_TIMEOUT_MS = 120_000;

export const RUNTIME_MODES = ['auto', 'codebuddy-acp', 'openai-compatible', 'off'] as const;
export type RuntimeMode = typeof RUNTIME_MODES[number];

export interface RuntimeConfig {
  mode: AgentRuntimeKind;
  required: boolean;
  cwd: string;
  timeoutMs: number;
  codebuddy?: { command: string; args: string[] };
}

interface LoadRuntimeConfigInput {
  mode: RuntimeMode;
  cwd: string;
  env: Record<string, string | undefined>;
  findExecutable?: (command: string) => Promise<string | undefined>;
}

export async function loadRuntimeConfig(input: LoadRuntimeConfigInput): Promise<RuntimeConfig> {
  const timeoutMs = parsePositiveInteger(input.env.AGENT_RUNTIME_TIMEOUT_MS) ?? DEFAULT_RUNTIME_TIMEOUT_MS;
  const baseConfig = { cwd: input.cwd, timeoutMs };

  if (input.mode === 'off') {
    return { mode: 'disabled', required: false, ...baseConfig };
  }

  if (input.mode === 'openai-compatible') {
    return { mode: 'openai-compatible', required: true, ...baseConfig };
  }

  const findExecutable = input.findExecutable
    ?? ((command: string) => findExecutableOnPath(command, input.cwd, input.env));
  const configuredCommand = nonEmpty(input.env.CODEBUDDY_COMMAND);
  const discoveredCommand = await findExecutable(configuredCommand ?? 'codebuddy');
  const codebuddyCommand = discoveredCommand ? resolve(input.cwd, discoveredCommand) : undefined;

  if (codebuddyCommand && (input.mode === 'auto' || input.mode === 'codebuddy-acp')) {
    return {
      mode: 'codebuddy-acp',
      required: input.mode === 'codebuddy-acp',
      ...baseConfig,
      codebuddy: { command: codebuddyCommand, args: ['--acp'] },
    };
  }

  if (input.mode === 'codebuddy-acp') {
    throw new Error('CodeBuddy ACP runtime required but codebuddy executable was not found.');
  }

  if (hasApiKey(input.env)) {
    return {
      mode: 'openai-compatible',
      required: false,
      ...baseConfig,
    };
  }

  return { mode: 'disabled', required: false, ...baseConfig };
}

function parsePositiveInteger(value: string | undefined): number | undefined {
  if (!value || !/^[1-9]\d*$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function hasApiKey(env: Record<string, string | undefined>): boolean {
  return [env.LLM_API_KEY, env.DEEPSEEK_API_KEY, env.OPENAI_API_KEY].some((value) => Boolean(nonEmpty(value)));
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed || undefined;
}

async function findExecutableOnPath(
  command: string,
  cwd: string,
  env: Record<string, string | undefined>,
): Promise<string | undefined> {
  const hasDirectory = command.includes('/') || command.includes('\\') || command.includes(sep);
  const roots = hasDirectory
    ? ['']
    : (env.PATH ?? '').split(delimiter).filter(Boolean);

  for (const root of roots) {
    const candidate = hasDirectory
      ? (isAbsolute(command) ? command : resolve(cwd, command))
      : resolve(cwd, root, command);
    for (const executable of executableCandidates(candidate, env.PATHEXT)) {
      try {
        const file = await stat(executable);
        if (!file.isFile()) continue;
        await access(executable, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
        return resolve(executable);
      } catch (error) {
        if (!isUnavailableExecutableError(error)) throw error;
      }
    }
  }

  return undefined;
}

function isUnavailableExecutableError(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('code' in error)) return false;
  return error.code === 'ENOENT' || error.code === 'EACCES' || error.code === 'ENOTDIR';
}

function executableCandidates(candidate: string, pathExt: string | undefined): string[] {
  if (process.platform !== 'win32' || extname(candidate)) return [candidate];
  const extensions = (pathExt ?? '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .map((extension) => extension.trim())
    .filter(Boolean);
  return [candidate, ...extensions.map((extension) => `${candidate}${extension}`)];
}
