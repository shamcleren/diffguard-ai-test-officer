import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestPlanItem } from '../planners/testPlan.js';
import { HttpActionRunner } from './httpActionRunner.js';
import type { ExecutionContext } from './runnerRegistry.js';
import type { SafeHttpRequest, SafeHttpResponse, SafeHttpTransport } from './safeHttpTransport.js';

test('HTTP runner records redacted request/response evidence and evaluates deterministic JSON assertions', async () => {
  const transport = fakeTransport({
    ...response(200, '{"finalPrice":76,"items":["dense","bm25"],"meta":{"requestId":"r1"}}'),
    headers: { 'content-type': 'application/json', 'set-cookie': 'session=secret', 'x-debug': 'must-redact' },
  });
  const item = httpItem();
  const result = await new HttpActionRunner({ transport }).run(item, context());
  assert.equal(result.status, 'passed');
  assert.deepEqual(result.evidence.http?.[0]?.response, {
    finalPrice: 76, items: ['dense', 'bm25'], meta: { requestId: 'r1' },
  });
  assert.equal(result.evidence.http?.[0]?.requestHeaders?.authorization, '[REDACTED]');
  assert.equal(result.evidence.http?.[0]?.responseHeaders?.['set-cookie'], '[REDACTED]');
  assert.equal(result.evidence.http?.[0]?.responseHeaders?.['x-debug'], '[REDACTED]');
  assert.equal(result.evidence.http?.[0]?.responseHeaders?.['content-type'], 'application/json');
  assert.equal(transport.requests.length, 1);
});

test('HTTP runner reports assertion and transport failures without throwing or leaking details', async () => {
  const mismatch = httpItem();
  mismatch.action = {
    ...(mismatch.action as Extract<TestPlanItem['action'], { kind: 'http' }>),
    assertions: [{ kind: 'status', equals: 201 }],
  };
  const failed = await new HttpActionRunner({ transport: fakeTransport(response(200, '{}')) }).run(mismatch, context());
  assert.equal(failed.status, 'failed');
  assert.equal(failed.category, 'test');

  const secret = 'transport-secret';
  const unavailable: SafeHttpTransport = { request: async () => { throw new Error(`connect ${secret}`); }, close: async () => undefined };
  const environment = await new HttpActionRunner({ transport: unavailable }).run(httpItem(), context());
  assert.equal(environment.status, 'not_run');
  assert.equal(environment.category, 'environment');
  assert(!JSON.stringify(environment).includes(secret));
});

test('HTTP runner defensively rejects unsafe JSON pointers and malformed JSON as test failures', async () => {
  const unsafe = httpItem();
  unsafe.action = {
    ...(unsafe.action as Extract<TestPlanItem['action'], { kind: 'http' }>),
    assertions: [{ kind: 'jsonEquals', path: '/__proto__', equals: 'x' }],
  };
  const unsafeResult = await new HttpActionRunner({ transport: fakeTransport(response(200, '{"x":1}')) }).run(unsafe, context());
  assert.equal(unsafeResult.category, 'test');

  const malformed = await new HttpActionRunner({ transport: fakeTransport(response(200, 'not-json')) }).run(httpItem(), context());
  assert.equal(malformed.category, 'test');
});

function httpItem(): TestPlanItem {
  return {
    id: 'HTTP-001', title: 'HTTP assertions', comparison: 'head-only', risk: { level: 'high', reason: 'risk' },
    source: 'diff', oracle: 'deterministic assertions', evidence: [], timeoutMs: 1_000,
    action: {
      kind: 'http', method: 'POST', url: 'https://api.example.test/preview',
      headers: { authorization: 'Bearer literal-secret', 'content-type': 'application/json' }, body: { amount: 100 },
      assertions: [
        { kind: 'status', equals: 200 },
        { kind: 'jsonEquals', path: '/finalPrice', equals: 76 },
        { kind: 'jsonNumberRange', path: '/finalPrice', min: 0, max: 100 },
        { kind: 'jsonContains', path: '/items', value: 'dense' },
        { kind: 'jsonRequiredKeys', path: '/meta', keys: ['requestId'] },
      ],
    },
  };
}

function response(status: number, body: string): SafeHttpResponse {
  return { status, headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(body), url: 'https://api.example.test/preview', redirects: 0, durationMs: 2 };
}

function fakeTransport(value: SafeHttpResponse) {
  const requests: SafeHttpRequest[] = [];
  const transport: SafeHttpTransport & { requests: SafeHttpRequest[] } = {
    requests,
    request: async (request) => { requests.push(request); return value; },
    close: async () => undefined,
  };
  return transport;
}

function context(): ExecutionContext {
  return {
    workspace: {} as ExecutionContext['workspace'], evidenceRoot: '/tmp/evidence',
    allowedOrigins: ['https://api.example.test'], networkPolicy: { allowPrivate: false },
  };
}
