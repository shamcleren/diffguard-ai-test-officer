import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ACTION_RESULT_LIMITS, normalizeActionResult, type ActionResult } from './actionResult.js';

test('normalizes action evidence into bounded redacted plain data', () => {
  const secret = 'super-secret-token-value';
  const processes = Array.from({ length: ACTION_RESULT_LIMITS.processes + 3 }, (_, index) => ({
    revision: 'head' as const,
    bin: 'node',
    args: ['--test'],
    cwd: '/sandbox',
    exitCode: index === 0 ? 1 : 0,
    durationMs: index,
    stdout: `${'x'.repeat(ACTION_RESULT_LIMITS.textBytes + 200)} ${secret}`,
    stderr: `Authorization: Bearer ${secret}`,
  }));
  const input: ActionResult = {
    id: 'NATIVE-001',
    title: 'native action',
    risk: 'high',
    status: 'failed',
    category: 'test',
    reason: `failure ${secret}`,
    evidence: { processes },
  };

  const normalized = normalizeActionResult(input, { API_TOKEN: secret });

  assert.equal(normalized.evidence.processes?.length, ACTION_RESULT_LIMITS.processes);
  assert(!JSON.stringify(normalized).includes(secret));
  assert(Buffer.byteLength(normalized.evidence.processes?.[0]?.stdout ?? '', 'utf8') <= ACTION_RESULT_LIMITS.textBytes);
  assert(Object.isFrozen(normalized));
  assert(Object.isFrozen(normalized.evidence));
});

test('rejects non-finite durations and malformed action result values', () => {
  assert.throws(() => normalizeActionResult({
    id: 'X',
    title: 'x',
    risk: 'low',
    status: 'passed',
    evidence: {
      processes: [{ revision: 'head', bin: 'x', args: [], cwd: '.', exitCode: 0, durationMs: Number.NaN }],
    },
  }), /duration/i);
});

test('normalization never turns unsafe JSON evidence keys into an object prototype', () => {
  const response = JSON.parse('{"__proto__":{"polluted":true},"safe":1}') as { [key: string]: never };
  const normalized = normalizeActionResult({
    id: 'HTTP-001', title: 'http', risk: 'high', status: 'passed',
    evidence: { http: [{ method: 'GET', url: 'https://example.test', status: 200, durationMs: 1, response }] },
  });
  const evidence = normalized.evidence.http?.[0]?.response as Record<string, unknown>;
  assert.equal(evidence.polluted, undefined);
  assert.equal(Object.getPrototypeOf(evidence), Object.prototype);
  assert.equal(evidence.safe, 1);
});
