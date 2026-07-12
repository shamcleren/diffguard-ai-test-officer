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
  ];
  for (const [index, candidate] of invalid.entries()) assertParity(candidate, false, `invalid-${index}`);
});

test('semantic contract explicitly lists constraints standard JSON Schema cannot faithfully express', () => {
  const codes = new Set<string>(TEST_PLAN_SEMANTIC_CONTRACT.map((entry) => entry.code));
  for (const code of [
    'canonical-plain-json',
    'bounded-utf8-and-graph',
    'prototype-sensitive-keys',
    'json-pointer-prototype-segments',
    'ordered-number-ranges',
    'substantive-mock-assertions',
    'aggregate-artifact-utf8-bytes',
  ]) assert.ok(codes.has(code), code);
  assert.ok(TEST_PLAN_SEMANTIC_CONTRACT.every((entry) => entry.description.length > 0));
});

function assertParity(candidate: unknown, expected: boolean, label: string): void {
  const jsonSchemaResult = validateJsonSchema(candidate);
  const zodResult = TEST_PLAN_SCHEMA.safeParse(candidate).success;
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
    evidence: string[];
    timeoutMs: number;
    action: {
      kind: 'browser';
      baseUrl: string;
      routeMocks: Array<{ urlPattern: string; method?: string; status: number; body?: unknown }>;
      steps: Array<Record<string, unknown>>;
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

function mutate(plan: MutablePlan, change: (plan: MutablePlan) => void): MutablePlan {
  const copy = structuredClone(plan);
  change(copy);
  return copy;
}
