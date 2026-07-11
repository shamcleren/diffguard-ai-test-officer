import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDiagnosticSanitizer } from './diagnosticSanitizer.js';

test('redacts configured and common secrets while stripping controls and bounding diagnostics', () => {
  const configuredSecret = 'configured-super-secret';
  const sanitizer = createDiagnosticSanitizer({
    PUBLIC_VALUE: 'visible',
    SERVICE_API_TOKEN: configuredSecret,
  }, 160);
  const raw = [
    '\u001b[31mfailed\u001b[0m\u0000',
    'Authorization: Bearer auth-secret',
    'Cookie: sid=cookie-secret',
    'api_key=api-secret token: token-secret password=pw-secret secret=hidden',
    configuredSecret,
    `/private/source/path/${'x'.repeat(400)}`,
  ].join('\n');

  const sanitized = sanitizer.sanitize(raw);

  assert.equal(sanitizer.sanitize(configuredSecret), '[REDACTED]');
  assert(sanitized.length <= 160);
  assert.doesNotMatch(sanitized, /\u001b|\u0000|auth-secret|cookie-secret|api-secret|token-secret|pw-secret|configured-super-secret/);
  assert.match(sanitized, /\[REDACTED\]/);
});
