import { resolve } from 'node:path';
import { assertPositiveSafeInteger } from './boundedStreams.js';

const DEFAULT_MAX_STRUCTURED_OUTPUT_BYTES = 1024 * 1024;
const DEFAULT_MAX_ACP_LINE_BYTES = 1024 * 1024;
const DEFAULT_MAX_EVENT_COUNT = 256;
const DEFAULT_MAX_EVENT_BYTES = 128 * 1024;

/** Configuration for the POSIX-only CodeBuddy ACP stdio runtime. */
export interface CodeBuddyAcpRuntimeConfig {
  command: string;
  args: string[];
  cwd: string;
  timeoutMs: number;
  env?: Record<string, string | undefined>;
  maxStructuredOutputBytes?: number;
  maxAcpLineBytes?: number;
  maxEventCount?: number;
  maxEventBytes?: number;
}

export interface NormalizedCodeBuddyAcpConfig extends CodeBuddyAcpRuntimeConfig {
  effectiveEnv: NodeJS.ProcessEnv;
  maxStructuredOutputBytes: number;
  maxAcpLineBytes: number;
  maxEventCount: number;
  maxEventBytes: number;
}

export function normalizeCodeBuddyAcpConfig(config: CodeBuddyAcpRuntimeConfig): NormalizedCodeBuddyAcpConfig {
  const normalized = {
    ...config,
    args: [...config.args],
    cwd: resolve(config.cwd),
    env: config.env ? { ...config.env } : undefined,
    effectiveEnv: { ...process.env, ...config.env },
    maxStructuredOutputBytes: config.maxStructuredOutputBytes ?? DEFAULT_MAX_STRUCTURED_OUTPUT_BYTES,
    maxAcpLineBytes: config.maxAcpLineBytes ?? DEFAULT_MAX_ACP_LINE_BYTES,
    maxEventCount: config.maxEventCount ?? DEFAULT_MAX_EVENT_COUNT,
    maxEventBytes: config.maxEventBytes ?? DEFAULT_MAX_EVENT_BYTES,
  };
  validateCodeBuddyAcpConfig(normalized);
  return normalized;
}

function validateCodeBuddyAcpConfig(config: NormalizedCodeBuddyAcpConfig): void {
  assertPositiveSafeInteger(config.timeoutMs, 'CodeBuddy ACP timeoutMs');
  assertPositiveSafeInteger(config.maxStructuredOutputBytes, 'CodeBuddy ACP maxStructuredOutputBytes');
  assertPositiveSafeInteger(config.maxAcpLineBytes, 'CodeBuddy ACP maxAcpLineBytes');
  assertPositiveSafeInteger(config.maxEventCount, 'CodeBuddy ACP maxEventCount');
  assertPositiveSafeInteger(config.maxEventBytes, 'CodeBuddy ACP maxEventBytes');
}
