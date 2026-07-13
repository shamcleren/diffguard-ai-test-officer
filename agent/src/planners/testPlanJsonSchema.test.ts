import assert from 'node:assert/strict';
import { test } from 'node:test';
import Ajv2020 from 'ajv/dist/2020.js';
import { TEST_PLAN_SCHEMA } from './testPlan.js';
import { TEST_PLAN_JSON_SCHEMA, TEST_PLAN_SEMANTIC_CONTRACT } from './testPlanJsonSchema.js';

const ajv = new Ajv2020({ allErrors: true, strict: false });
ajv.addFormat('uri', (value: string) => {
  try { return ['http:', 'https:'].includes(new URL(value).protocol); } catch { return false; }
});
const validateJsonSchema = ajv.compile(TEST_PLAN_JSON_SCHEMA);

test('Draft 2020 schema and TestPlan Zod schema agree on expressible valid inputs', () => {
  const valid = [
    validPlan(),
    validActionPlan({
      kind: 'native',
      command: { bin: 'vitest', args: ['run', 'tests/unit.test.ts'], cwd: '.', envKeys: ['CI'] },
      expectedExitCode: 0,
    }),
    validActionPlan({
      kind: 'http', method: 'POST', url: 'https://example.test:8443/query?mode=full',
      headers: { 'content-type': 'application/json', 'x_trace-id': 'abc\t123' },
      body: { query: 'hello', flags: [true, null, 2.5] },
      assertions: [
        { kind: 'status', equals: 200 },
        { kind: 'jsonNumberRange', path: '/score', min: 0, max: 1 },
        { kind: 'jsonContains', path: '/items', value: { id: 1 } },
      ],
    }),
    validActionPlan({
      kind: 'mock', journalUrl: 'http://127.0.0.1:8080/journal',
      request: { method: 'POST', path: '/events', body: { ok: true } },
      assertions: {
        count: { min: 0, max: 0 },
        body: [{ kind: 'jsonRequiredKeys', path: '', keys: ['event_id'] }],
      },
    }),
    mutate(validPlan(), (plan) => {
      plan.items[0]!.action.steps.push({
        op: 'assertRequestJson', urlPattern: '/api/query/', path: '/items/0/a~0b/~1slash', equals: { ok: true },
      });
      plan.generatedArtifacts.push({ relativePath: 'tests/fixtures/case-1.json', content: '{}', purpose: 'fixture' });
    }),
    mutate(validPlan(), (plan) => {
      plan.items[0]!.action.baseUrl = 'https://example.test:8443/app';
      plan.items[0]!.timeoutMs = 1_800_000;
      plan.items[0]!.action.routeMocks.push({ urlPattern: '/api/query/', method: 'POST', status: 200, body: null });
    }),
    mutate(validPlan(), (plan) => {
      plan.items[0]!.evidence = [{ kind: 'browser-request', description: 'Observed  request payload' }];
      plan.items[0]!.action.start = {
        bin: 'node', args: ['tests/server.mjs'], cwd: '.', envKeys: ['CI'],
      };
      plan.items[0]!.action.routeMocks.push({
        urlPattern: 'https://example.test/api/query/', method: 'POST', status: 201,
        headers: { 'x-test': 'yes' }, body: { ok: true },
      });
      plan.items[0]!.action.steps.push({
        op: 'click', locator: { by: 'role', value: 'button', name: 'Run query' },
      });
      plan.gaps.push({ code: 'optional-gap', detail: 'Optional warning is retained.', severity: 'warning' });
    }),
  ];
  for (const [index, candidate] of valid.entries()) assertParity(candidate, true, `valid-${index}`);
});

test('Draft 2020 schema and TestPlan Zod schema agree on expressible invalid inputs', () => {
  const invalid = [
    mutate(validPlan(), (plan) => { plan.generatedArtifacts.push({ relativePath: 'tests/./case.ts', content: '', purpose: 'test' }); }),
    mutate(validPlan(), (plan) => { plan.generatedArtifacts.push({ relativePath: `tests/${'x'.repeat(256)}.ts`, content: '', purpose: 'test' }); }),
    mutate(validPlan(), (plan) => { plan.items[0]!.action.steps.push({ op: 'assertRequestJson', urlPattern: '/api/', path: 'items/0', equals: true }); }),
    mutate(validPlan(), (plan) => { plan.items[0]!.action.steps.push({ op: 'assertRequestJson', urlPattern: '/api/', path: '/bad~2escape', equals: true }); }),
    mutate(validPlan(), (plan) => { plan.items[0]!.title = '   '; }),
    mutate(validPlan(), (plan) => { plan.items[0]!.action.baseUrl = 'not-an-absolute-http-url'; }),
    mutate(validPlan(), (plan) => { delete (plan.items[0]!.action as Partial<typeof plan.items[0]['action']>).routeMocks; }),
    mutate(validPlan(), (plan) => { plan.items[0]!.timeoutMs = 99; }),
    mutate(validPlan(), (plan) => { plan.items[0]!.action.steps = []; }),
    mutate(validPlan(), (plan) => { (plan.items[0]! as unknown as Record<string, unknown>).invented = true; }),
    validActionPlan({
      kind: 'native', command: { bin: 'vitest', args: [], cwd: '.', envKeys: [] }, expectedExitCode: 256,
    }),
    validActionPlan({
      kind: 'http', method: 'POST', url: 'ftp://example.test/query',
      assertions: [{ kind: 'status', equals: 200 }],
    }),
    validActionPlan({
      kind: 'http', method: 'GET', url: 'https://example.test/query',
      headers: { '': 'empty-name' }, assertions: [{ kind: 'status', equals: 200 }],
    }),
    validActionPlan({
      kind: 'http', method: 'GET', url: 'https://example.test/query',
      headers: { 'bad header': 'space', good: 'line\rbreak' }, assertions: [{ kind: 'status', equals: 200 }],
    }),
    validActionPlan({
      kind: 'http', method: 'GET', url: 'https://example.test/query',
      headers: { constructor: 'prototype-sensitive' }, assertions: [{ kind: 'status', equals: 200 }],
    }),
    validActionPlan({
      kind: 'http', method: 'GET', url: 'https://example.test/query',
      headers: { [`x-${'a'.repeat(255)}`]: 'oversize' }, assertions: [{ kind: 'status', equals: 200 }],
    }),
    validActionPlan({
      kind: 'http', method: 'GET', url: 'https://example.test/query',
      headers: Object.fromEntries(Array.from({ length: 65 }, (_, index) => [`x-${index}`, 'value'])),
      assertions: [{ kind: 'status', equals: 200 }],
    }),
    validActionPlan({
      kind: 'browser', baseUrl: '/relative', routeMocks: [],
      steps: [{ op: 'goto', path: '/' }],
    }),
    validActionPlan({
      kind: 'browser', baseUrl: 'https://example.test',
      routeMocks: [{ urlPattern: '/api/', status: 200, headers: { 'bad:key': 'value' } }],
      steps: [{ op: 'goto', path: '/' }],
    }),
    validActionPlan({
      kind: 'mock', journalUrl: 'file:///tmp/journal',
      request: { method: 'POST', path: '/events' }, assertions: { count: { min: 1 } },
    }),
    validActionPlan({
      kind: 'mock', journalUrl: 'https://example.test/journal',
      request: { method: 'POST', path: '/events' }, assertions: { count: { min: 10_001 } },
    }),
    mutate(validPlan(), (plan) => {
      plan.items[0]!.action.steps.push({
        op: 'assertRequestJson', urlPattern: '/api/', path: `${'/x'.repeat(65)}`, equals: 1,
      });
    }),
    mutate(validPlan(), (plan) => {
      plan.items[0]!.action.steps.push({
        op: 'assertRequestJson', urlPattern: '/api/', path: `/${'~0'.repeat(200)}`, equals: 1,
      });
    }),
    mutate(validPlan(), (plan) => { plan.items[0]!.title = `${'x'.repeat(512)} `; }),
    mutate(validPlan(), (plan) => { plan.items[0]!.title = ' Browser behavior check'; }),
    mutate(validPlan(), (plan) => { plan.items[0]!.title = 'Browser behavior check\n'; }),
    mutate(validPlan(), (plan) => { plan.items[0]!.action.baseUrl = ' https://example.test/app'; }),
    mutate(validPlan(), (plan) => { plan.items[0]!.action.baseUrl = 'https://example.test/app\n'; }),
    validActionPlan({
      kind: 'http', method: 'GET', url: 'https://example.test/query ',
      assertions: [{ kind: 'status', equals: 200 }],
    }),
    validActionPlan({
      kind: 'native', command: { bin: 'vitest ', args: [], cwd: '.', envKeys: [] }, expectedExitCode: 0,
    }),
    validActionPlan({
      kind: 'mock', journalUrl: 'https://example.test/journal ',
      request: { method: 'POST', path: '/events' }, assertions: { count: { min: 1 } },
    }),
  ];
  for (const [index, candidate] of invalid.entries()) assertParity(candidate, false, `invalid-${index}`);
});

test('accepted TestPlan strings preserve their exact input instead of being silently trimmed', () => {
  const candidate = validPlan();
  candidate.items[0]!.title = 'Browser  behavior check';
  candidate.items[0]!.risk.reason = 'User-visible  behavior changed.';
  candidate.items[0]!.action.steps.push({
    op: 'assertRequestJson', urlPattern: 'https://example.test/api/query/', path: '', equals: true,
  });

  const parsed = TEST_PLAN_SCHEMA.parse(candidate);
  assert.equal(parsed.items[0]?.title, candidate.items[0]!.title);
  assert.equal(parsed.items[0]?.risk.reason, candidate.items[0]!.risk.reason);
  const lastStep = parsed.items[0]?.action.kind === 'browser' ? parsed.items[0].action.steps.at(-1) : undefined;
  assert.ok(lastStep?.op === 'assertRequestJson');
  assert.equal(lastStep.urlPattern, 'https://example.test/api/query/');
});

test('absolute URL contracts accept uppercase HTTP schemes and reject every raw whitespace or control character', () => {
  const uppercase = 'HTTPS://example.test/query';
  const validActions = [
    validActionPlan({
      kind: 'http', method: 'GET', url: uppercase,
      assertions: [{ kind: 'status', equals: 200 }],
    }),
    validActionPlan({
      kind: 'browser', baseUrl: uppercase,
      routeMocks: [{ urlPattern: '/api/**', status: 200 }],
      steps: [{ op: 'goto', path: '/' }],
    }),
    validActionPlan({
      kind: 'mock', journalUrl: uppercase,
      request: { method: 'POST', path: '/events' }, assertions: { count: { min: 1 } },
    }),
  ];
  for (const [index, candidate] of validActions.entries()) assertParity(candidate, true, `uppercase-url-${index}`);

  const invalidUrls = [
    'https://exa\nmple.test/query',
    'https://exa\tmple.test/query',
    'https://exa mple.test/query',
    'https://exa\u00a0mple.test/query',
    'https://exa\u0001mple.test/query',
    'https://exa\u007fmple.test/query',
  ];
  for (const [urlIndex, url] of invalidUrls.entries()) {
    const invalidActions = [
      validActionPlan({
        kind: 'http', method: 'GET', url,
        assertions: [{ kind: 'status', equals: 200 }],
      }),
      validActionPlan({
        kind: 'browser', baseUrl: url, routeMocks: [{ urlPattern: '/api/**', status: 200 }],
        steps: [{ op: 'goto', path: '/' }],
      }),
      validActionPlan({
        kind: 'mock', journalUrl: url,
        request: { method: 'POST', path: '/events' }, assertions: { count: { min: 1 } },
      }),
    ];
    for (const [actionIndex, candidate] of invalidActions.entries()) {
      assertParity(candidate, false, `raw-url-${urlIndex}-${actionIndex}`);
    }
  }
});

test('Draft 2020 schema and TestPlan Zod schema both reject malformed HTTP header names', () => {
  const candidate = mutate(validPlan(), (plan) => {
    plan.items[0]!.action.routeMocks.push({
      urlPattern: '/api/query/', status: 200, headers: { 'bad:key': 'value' },
    });
  });
  const zodResult = TEST_PLAN_SCHEMA.safeParse(candidate).success;
  const jsonSchemaResult = validateJsonSchema(candidate);

  assert.equal(zodResult, false, 'Zod must reject a colon in an HTTP header name');
  assert.equal(jsonSchemaResult, false, `Ajv errors=${JSON.stringify(validateJsonSchema.errors)}`);
});

test('Draft 2020 schema expresses prototype, JSON-pointer, and substantive mock constraints', () => {
  const pointer = mutate(validPlan(), (plan) => {
    plan.items[0]!.action.steps.push({
      op: 'assertRequestJson', urlPattern: '/api/', path: '/constructor', equals: true,
    });
  });
  const prototypeBody = validActionPlan({
    kind: 'http', method: 'POST', url: 'https://example.test/query',
    body: JSON.parse('{"constructor":true}') as unknown,
    assertions: [{ kind: 'status', equals: 200 }],
  });
  const emptyMock = validActionPlan({
    kind: 'mock', journalUrl: 'https://example.test/journal',
    request: { method: 'POST', path: '/events' }, assertions: { count: { min: 0 } },
  });

  assertParity(pointer, false, 'prototype-sensitive pointer');
  assertParity(prototypeBody, false, 'prototype-sensitive JSON body key');
  assertParity(emptyMock, false, 'non-substantive mock count');
  const semanticCodes = new Set<string>(TEST_PLAN_SEMANTIC_CONTRACT.map((entry) => entry.code));
  assert.equal(semanticCodes.has('prototype-sensitive-keys'), false);
  assert.equal(semanticCodes.has('json-pointer-prototype-segments'), false);
  assert.equal(semanticCodes.has('substantive-mock-assertions'), false);
});

test('semantic contract explicitly lists constraints standard JSON Schema cannot faithfully express', () => {
  const codes = new Set<string>(TEST_PLAN_SEMANTIC_CONTRACT.map((entry) => entry.code));
  for (const code of [
    'canonical-plain-json',
    'bounded-utf8-and-graph',
    'ordered-number-ranges',
    'aggregate-artifact-utf8-bytes',
  ]) assert.ok(codes.has(code), code);
  assert.ok(TEST_PLAN_SEMANTIC_CONTRACT.every((entry) => entry.description.length > 0));
});

function assertParity(candidate: unknown, expected: boolean, label: string): void {
  const jsonSchemaResult = validateJsonSchema(candidate);
  let zodResult = false;
  try { zodResult = TEST_PLAN_SCHEMA.safeParse(candidate).success; } catch { zodResult = false; }
  assert.equal(zodResult, expected, `${label}: Zod expectation`);
  assert.equal(jsonSchemaResult, expected, `${label}: Ajv errors=${JSON.stringify(validateJsonSchema.errors)}`);
  assert.equal(jsonSchemaResult, zodResult, `${label}: schema parity`);
}

interface MutablePlan {
  version: 1;
  items: Array<{
    id: string;
    title: string;
    comparison: 'head-only';
    risk: { level: 'high'; reason: string };
    source: string;
    oracle: string;
    evidence: Array<string | { kind: string; description: string }>;
    timeoutMs: number;
    action: {
      kind: 'browser';
      baseUrl: string;
      routeMocks: Array<{ urlPattern: string; method?: string; status: number; headers?: Record<string, string>; body?: unknown }>;
      steps: Array<Record<string, unknown>>;
      start?: { bin: string; args: string[]; cwd: string; envKeys: string[] };
    };
  }>;
  generatedArtifacts: Array<{ relativePath: string; content: string; purpose: 'test' | 'fixture' | 'mock' }>;
  gaps: Array<{ code: string; detail: string; severity?: 'blocking' | 'warning' }>;
}

function validPlan(): MutablePlan {
  return {
    version: 1,
    items: [{
      id: 'BROWSER-CHECK',
      title: 'Browser behavior check',
      comparison: 'head-only',
      risk: { level: 'high', reason: 'User-visible behavior changed.' },
      source: 'checkout evidence',
      oracle: 'The machine-observed browser state matches the expected state.',
      evidence: ['browser-dom'],
      timeoutMs: 30_000,
      action: {
        kind: 'browser',
        baseUrl: 'http://127.0.0.1:3000',
        routeMocks: [],
        steps: [{ op: 'goto', path: '/' }, { op: 'assertVisible', locator: { by: 'role', value: 'main' } }],
      },
    }],
    generatedArtifacts: [],
    gaps: [],
  };
}

function validActionPlan(action: unknown): unknown {
  return {
    version: 1,
    items: [{
      id: 'ACTION-CHECK', title: 'Action behavior check', comparison: 'head-only',
      risk: { level: 'high', reason: 'Machine-visible behavior changed.' },
      source: 'checkout evidence', oracle: 'The machine observation matches the expected state.',
      evidence: ['process-exit'], timeoutMs: 30_000, action,
    }],
    generatedArtifacts: [], gaps: [],
  };
}

function mutate(plan: MutablePlan, change: (plan: MutablePlan) => void): MutablePlan {
  const copy = structuredClone(plan);
  change(copy);
  return copy;
}
