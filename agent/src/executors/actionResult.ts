import { createDiagnosticSanitizer } from '../runtime/diagnosticSanitizer.js';
import type { JsonValue } from '../planners/testPlan.js';

export const ACTION_RESULT_LIMITS = Object.freeze({
  idCharacters: 64,
  titleCharacters: 512,
  reasonCharacters: 2_048,
  textBytes: 64 * 1024,
  processes: 32,
  http: 32,
  requests: 128,
  files: 128,
  headers: 64,
  args: 128,
  console: 128,
});

export type ActionStatus = 'passed' | 'failed' | 'skipped' | 'not_run';
export type FailureCategory = 'business' | 'environment' | 'test' | 'mock' | 'baseline' | 'unknown';
export type ActionRevision = 'base' | 'head';

export interface ActionRun {
  revision: ActionRevision;
  status: ActionStatus;
  exitCode?: number;
  durationMs: number;
  timedOut?: boolean;
  summary?: string;
}

export interface ProcessEvidence {
  revision: ActionRevision;
  bin: string;
  args: string[];
  cwd: string;
  exitCode: number;
  durationMs: number;
  timedOut?: boolean;
  stdout?: string;
  stderr?: string;
}

export interface HttpEvidence {
  method: string;
  url: string;
  status?: number;
  durationMs: number;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  request?: JsonValue | string;
  response?: JsonValue | string;
  truncated?: boolean;
}

export interface RequestEvidence {
  method: string;
  url: string;
  path?: string;
  body?: JsonValue | string;
  matched?: boolean;
}

export interface ConsoleEvidence {
  level: string;
  text: string;
}

export interface FileEvidence {
  kind: 'screenshot' | 'trace' | 'video' | 'report' | 'generated';
  path: string;
}

export interface ActionEvidence {
  processes?: ProcessEvidence[];
  http?: HttpEvidence[];
  requests?: RequestEvidence[];
  console?: ConsoleEvidence[];
  files?: FileEvidence[];
}

export interface ActionResult {
  id: string;
  title: string;
  risk: 'low' | 'medium' | 'high';
  status: ActionStatus;
  category?: FailureCategory;
  reason?: string;
  base?: ActionRun;
  head?: ActionRun;
  evidence: ActionEvidence;
}

const PUBLIC_EVIDENCE_HEADERS = new Set(['accept', 'accept-language', 'content-length', 'content-type']);

export function isPublicEvidenceHeaderName(name: string): boolean {
  return PUBLIC_EVIDENCE_HEADERS.has(name.toLowerCase());
}

export function redactEvidenceHeaders(headers: Record<string, string>): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers).slice(0, ACTION_RESULT_LIMITS.headers)) {
    const key = name.toLowerCase();
    normalized[key] = isPublicEvidenceHeaderName(key) ? value : '[REDACTED]';
  }
  return normalized;
}

export function normalizeActionResult(
  input: ActionResult,
  diagnosticEnv: Record<string, string | undefined> = {},
): Readonly<ActionResult> {
  const sanitizer = createDiagnosticSanitizer(diagnosticEnv, ACTION_RESULT_LIMITS.textBytes);
  validateEnum(input.risk, ['low', 'medium', 'high'], 'risk');
  validateEnum(input.status, ['passed', 'failed', 'skipped', 'not_run'], 'status');
  if (input.category !== undefined) {
    validateEnum(input.category, ['business', 'environment', 'test', 'mock', 'baseline', 'unknown'], 'category');
  }
  const normalized: ActionResult = {
    id: boundedText(input.id, ACTION_RESULT_LIMITS.idCharacters, sanitizer.sanitize),
    title: boundedText(input.title, ACTION_RESULT_LIMITS.titleCharacters, sanitizer.sanitize),
    risk: input.risk,
    status: input.status,
    ...(input.category ? { category: input.category } : {}),
    ...(input.reason !== undefined
      ? { reason: boundedText(input.reason, ACTION_RESULT_LIMITS.reasonCharacters, sanitizer.sanitize) }
      : {}),
    ...(input.base ? { base: normalizeRun(input.base, sanitizer.sanitize) } : {}),
    ...(input.head ? { head: normalizeRun(input.head, sanitizer.sanitize) } : {}),
    evidence: normalizeEvidence(input.evidence ?? {}, sanitizer.sanitize, sanitizer.sanitizeTail),
  };
  return deepFreeze(normalized);
}

function normalizeEvidence(
  evidence: ActionEvidence,
  sanitize: (value: unknown) => string,
  sanitizeTail: (value: unknown) => string,
): ActionEvidence {
  return {
    ...(evidence.processes ? {
      processes: evidence.processes.slice(0, ACTION_RESULT_LIMITS.processes).map((entry) => {
        assertFiniteDuration(entry.durationMs);
        return {
          revision: entry.revision,
          bin: boundedText(entry.bin, 256, sanitize),
          args: entry.args.slice(0, ACTION_RESULT_LIMITS.args).map((arg) => boundedText(arg, 4_096, sanitize)),
          cwd: boundedText(entry.cwd, 4_096, sanitize),
          exitCode: safeInteger(entry.exitCode, 'process exitCode'),
          durationMs: entry.durationMs,
          ...(entry.timedOut ? { timedOut: true } : {}),
          ...(entry.stdout !== undefined ? { stdout: boundedUtf8Tail(sanitizeTail(entry.stdout), ACTION_RESULT_LIMITS.textBytes) } : {}),
          ...(entry.stderr !== undefined ? { stderr: boundedUtf8Tail(sanitizeTail(entry.stderr), ACTION_RESULT_LIMITS.textBytes) } : {}),
        };
      }),
    } : {}),
    ...(evidence.http ? {
      http: evidence.http.slice(0, ACTION_RESULT_LIMITS.http).map((entry) => {
        assertFiniteDuration(entry.durationMs);
        return {
          method: boundedText(entry.method, 16, sanitize),
          url: boundedText(entry.url, 8_192, sanitize),
          ...(entry.status !== undefined ? { status: safeInteger(entry.status, 'HTTP status') } : {}),
          durationMs: entry.durationMs,
          ...(entry.requestHeaders ? { requestHeaders: normalizeHeaders(entry.requestHeaders, sanitize) } : {}),
          ...(entry.responseHeaders ? { responseHeaders: normalizeHeaders(entry.responseHeaders, sanitize) } : {}),
          ...(entry.request !== undefined ? { request: normalizeEvidenceValue(entry.request, sanitize) } : {}),
          ...(entry.response !== undefined ? { response: normalizeEvidenceValue(entry.response, sanitize) } : {}),
          ...(entry.truncated ? { truncated: true } : {}),
        };
      }),
    } : {}),
    ...(evidence.requests ? {
      requests: evidence.requests.slice(0, ACTION_RESULT_LIMITS.requests).map((entry) => ({
        method: boundedText(entry.method, 16, sanitize),
        url: boundedText(entry.url, 8_192, sanitize),
        ...(entry.path !== undefined ? { path: boundedText(entry.path, 4_096, sanitize) } : {}),
        ...(entry.body !== undefined ? { body: normalizeEvidenceValue(entry.body, sanitize) } : {}),
        ...(entry.matched !== undefined ? { matched: Boolean(entry.matched) } : {}),
      })),
    } : {}),
    ...(evidence.console ? {
      console: evidence.console.slice(0, ACTION_RESULT_LIMITS.console).map((entry) => ({
        level: boundedText(entry.level, 32, sanitize),
        text: boundedUtf8Tail(redactDiagnosticText(sanitize(entry.text)), ACTION_RESULT_LIMITS.textBytes),
      })),
    } : {}),
    ...(evidence.files ? {
      files: evidence.files.slice(0, ACTION_RESULT_LIMITS.files).map((entry) => ({
        kind: entry.kind,
        path: boundedText(entry.path, 4_096, sanitize),
      })),
    } : {}),
  };
}

function redactDiagnosticText(value: string): string {
  return value.replace(/((?:authorization|cookie|token|api[-_]?key|apikey|secret|password|credential|session)\s*[:=]\s*)[^\s,;]+/gi, '$1[REDACTED]');
}

function normalizeRun(run: ActionRun, sanitize: (value: unknown) => string): ActionRun {
  assertFiniteDuration(run.durationMs);
  validateEnum(run.revision, ['base', 'head'], 'revision');
  validateEnum(run.status, ['passed', 'failed', 'skipped', 'not_run'], 'run status');
  return {
    revision: run.revision,
    status: run.status,
    ...(run.exitCode !== undefined ? { exitCode: safeInteger(run.exitCode, 'run exitCode') } : {}),
    durationMs: run.durationMs,
    ...(run.timedOut ? { timedOut: true } : {}),
    ...(run.summary !== undefined ? { summary: boundedText(run.summary, ACTION_RESULT_LIMITS.reasonCharacters, sanitize) } : {}),
  };
}

function normalizeHeaders(headers: Record<string, string>, sanitize: (value: unknown) => string): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers).slice(0, ACTION_RESULT_LIMITS.headers)) {
    const key = boundedText(name.toLowerCase(), 256, sanitize);
    normalized[key] = isPublicEvidenceHeaderName(key)
      ? boundedText(value, 4_096, sanitize)
      : '[REDACTED]';
  }
  return normalized;
}

function normalizeEvidenceValue(value: JsonValue | string, sanitize: (value: unknown) => string): JsonValue | string {
  if (typeof value === 'string') return boundedUtf8Tail(sanitize(value), ACTION_RESULT_LIMITS.textBytes);
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text, 'utf8') > ACTION_RESULT_LIMITS.textBytes) return boundedUtf8Tail(sanitize(text), ACTION_RESULT_LIMITS.textBytes);
  return redactJson(value, sanitize);
}

function redactJson(value: JsonValue, sanitize: (value: unknown) => string): JsonValue {
  if (typeof value === 'string') return boundedText(value, 32_768, sanitize);
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
  if (Array.isArray(value)) return value.slice(0, 256).map((entry) => redactJson(entry, sanitize));
  const result: Record<string, JsonValue> = {};
  for (const [key, entry] of Object.entries(value).slice(0, 256)) {
    if (key === '__proto__' || key === 'prototype' || key === 'constructor') continue;
    result[key] = isSensitiveFieldName(key)
      ? '[REDACTED]'
      : redactJson(entry, sanitize);
  }
  return result;
}

function isSensitiveFieldName(name: string): boolean {
  return /authorization|cookie|token|api[-_]?key|apikey|secret|password|credential|session/i.test(name);
}

function boundedText(value: unknown, maximum: number, sanitize: (value: unknown) => string): string {
  const text = sanitize(value);
  return text.length <= maximum ? text : `${text.slice(0, Math.max(0, maximum - 12))}…[truncated]`;
}

function boundedUtf8Tail(value: string, maximum: number): string {
  if (Buffer.byteLength(value, 'utf8') <= maximum) return value;
  const marker = '…[truncated]';
  const bytes = Buffer.from(value, 'utf8');
  const available = maximum - Buffer.byteLength(marker, 'utf8');
  let start = Math.max(0, bytes.length - available);
  while (start < bytes.length && ((bytes[start] as number) & 0xc0) === 0x80) start += 1;
  return `${marker}${bytes.subarray(start).toString('utf8')}`;
}

function assertFiniteDuration(value: number): void {
  if (!Number.isFinite(value) || value < 0) throw new Error('Action duration must be a finite non-negative number.');
}

function safeInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value)) throw new Error(`${label} must be a safe integer.`);
  return value;
}

function validateEnum<T extends string>(value: T, allowed: readonly T[], label: string): void {
  if (!allowed.includes(value)) throw new Error(`Action ${label} is invalid.`);
}

function deepFreeze<T>(value: T): Readonly<T> {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Reflect.ownKeys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor && 'value' in descriptor) deepFreeze(descriptor.value);
    }
  }
  return value;
}
