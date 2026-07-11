const SECRET_ENV_KEY = /secret|token|key|auth|cookie|password/i;
const ANSI_ESCAPE = /\u001B(?:[@-_]|\[[0-?]*[ -/]*[@-~])/g;
const CONTROL_CHARACTER = /[\u0000-\u001F\u007F-\u009F]/g;
const TRUNCATED_SUFFIX = '…[truncated]';
export const DEFAULT_DIAGNOSTIC_MAX_FIELD_CHARS = 2_048;

export interface DiagnosticSanitizer {
  sanitize(value: unknown): string;
  sanitizeTail(value: unknown): string;
}

export function createDiagnosticSanitizer(
  env: Record<string, string | undefined>,
  maxFieldChars = DEFAULT_DIAGNOSTIC_MAX_FIELD_CHARS,
): DiagnosticSanitizer {
  if (!Number.isSafeInteger(maxFieldChars) || maxFieldChars <= TRUNCATED_SUFFIX.length) {
    throw new Error('Diagnostic maxFieldChars must be a positive safe integer larger than the truncation marker.');
  }
  const exactSecrets = Object.entries(env)
    .filter(([key, value]) => SECRET_ENV_KEY.test(key) && Boolean(value))
    .map(([, value]) => value as string)
    .sort((left, right) => right.length - left.length);

  return {
    sanitize(value: unknown): string {
      const sanitized = sanitizeUnbounded(value, exactSecrets);
      if (sanitized.length <= maxFieldChars) return sanitized;
      return `${sanitized.slice(0, maxFieldChars - TRUNCATED_SUFFIX.length)}${TRUNCATED_SUFFIX}`;
    },
    sanitizeTail(value: unknown): string {
      const sanitized = sanitizeUnbounded(value, exactSecrets);
      if (sanitized.length <= maxFieldChars) return sanitized;
      return `${TRUNCATED_SUFFIX}${sanitized.slice(-(maxFieldChars - TRUNCATED_SUFFIX.length))}`;
    },
  };
}

function sanitizeUnbounded(value: unknown, exactSecrets: string[]): string {
  let sanitized = String(value ?? '').replace(ANSI_ESCAPE, '');
  for (const secret of exactSecrets) sanitized = sanitized.split(secret).join('[REDACTED]');
  return redactCommonSecrets(sanitized).replace(CONTROL_CHARACTER, '');
}

function redactCommonSecrets(value: string): string {
  return value
    .replace(/^\s*(?:proxy-)?authorization\s*:\s*.*$/gim, 'Authorization: [REDACTED]')
    .replace(/^\s*(?:set-)?cookie\s*:\s*.*$/gim, 'Cookie: [REDACTED]')
    .replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [REDACTED]')
    .replace(/\b(api[_-]?key|access[_-]?token|token|password|secret|cookie|authorization)\s*[:=]\s*["']?[^\s,;"']+/gi, '$1=[REDACTED]');
}
