import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestPlanItem } from '../planners/testPlan.js';
import { MockActionRunner } from './mockActionRunner.js';
import type { ExecutionContext } from './runnerRegistry.js';
import type { SafeHttpResponse, SafeHttpTransport } from './safeHttpTransport.js';

test('mock runner deterministically matches method, same-origin path, body and count', async () => {
  const journal = {
    requests: [
      { method: 'POST', path: '/payments/authorize', body: { amount: 76, channels: ['dense', 'bm25'] } },
      { method: 'GET', path: '/health' },
    ],
  };
  const result = await new MockActionRunner({ transport: transport(journal) }).run(mockItem(), context());
  assert.equal(result.status, 'passed');
  assert.equal(result.evidence.requests?.length, 1);
  assert.equal(result.evidence.requests?.[0]?.matched, true);
});

test('mock runner classifies journal transport/schema errors as environment and assertion failures as mock', async () => {
  const invalid = await new MockActionRunner({ transport: transport({ requests: [{ method: 7, path: '/x' }] }) }).run(mockItem(), context());
  assert.equal(invalid.status, 'not_run');
  assert.equal(invalid.category, 'environment');

  const absent = await new MockActionRunner({ transport: transport({ requests: [] }) }).run(mockItem(), context());
  assert.equal(absent.status, 'failed');
  assert.equal(absent.category, 'mock');

  const crossOrigin = mockItem();
  crossOrigin.action = {
    ...(crossOrigin.action as Extract<TestPlanItem['action'], { kind: 'mock' }>),
    request: { method: 'POST', path: 'https://evil.test/payments/authorize', body: { amount: 76 } },
  };
  const rejected = await new MockActionRunner({ transport: transport({ requests: [] }) }).run(crossOrigin, context());
  assert.equal(rejected.category, 'environment');
});

function mockItem(): TestPlanItem {
  return {
    id: 'MOCK-001', title: 'payment journal', comparison: 'head-only', risk: { level: 'high', reason: 'risk' },
    source: 'diff', oracle: 'journal', evidence: [], timeoutMs: 1_000,
    action: {
      kind: 'mock', journalUrl: 'https://mock.example.test/__journal',
      request: { method: 'POST', path: '/payments/authorize', body: { amount: 76, channels: ['dense', 'bm25'] } },
      assertions: {
        count: { min: 1, max: 1 },
        body: [
          { kind: 'jsonEquals', path: '/amount', equals: 76 },
          { kind: 'jsonContains', path: '/channels', value: 'bm25' },
        ],
      },
    },
  };
}

function transport(body: unknown): SafeHttpTransport {
  const response: SafeHttpResponse = {
    status: 200, headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify(body)),
    url: 'https://mock.example.test/__journal', redirects: 0, durationMs: 1,
  };
  return { request: async () => response, close: async () => undefined };
}

function context(): ExecutionContext {
  return {
    workspace: {} as ExecutionContext['workspace'], evidenceRoot: '/tmp/evidence',
    allowedOrigins: ['https://mock.example.test'], networkPolicy: { allowPrivate: false },
  };
}
