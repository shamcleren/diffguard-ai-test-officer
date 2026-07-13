import { ABSOLUTE_HTTP_URL_RAW_PATTERN, TEST_PLAN_LIMITS } from './testPlan.js';

export const TEST_PLAN_SEMANTIC_CONTRACT = Object.freeze([
  { code: 'canonical-plain-json', description: 'Input must be lossless canonical plain JSON without accessors, custom prototypes, aliases, cycles, sparse arrays, or non-JSON values.' },
  { code: 'bounded-utf8-and-graph', description: 'The complete input is bounded by UTF-8 bytes, traversed node count, nesting depth, array length, and key byte limits before parsing.' },
  { code: 'ordered-number-ranges', description: 'Every supplied numeric minimum must be less than or equal to its maximum.' },
  { code: 'aggregate-artifact-utf8-bytes', description: 'Generated artifact contents have per-artifact and aggregate UTF-8 byte limits.' },
] as const);

const evidenceKinds = [
  'process-exit', 'process-output', 'http-request', 'http-response', 'browser-request',
  'browser-screenshot', 'browser-trace', 'mock-journal', 'native-exit', 'native-stdout',
  'http-status', 'http-json', 'browser-dom', 'mock-count', 'mock-body',
] as const;

const strictObject = (properties: Record<string, unknown>, required: string[]) => ({
  type: 'object', properties, required, additionalProperties: false,
});
const nonBlankString = (maxLength: number) => ({
  type: 'string', minLength: 1, maxLength, pattern: '^(?:\\S|\\S[\\s\\S]*\\S)$',
});
const absoluteHttpUrl = (maxLength: number) => ({
  type: 'string', minLength: 1, maxLength, format: 'uri', pattern: ABSOLUTE_HTTP_URL_RAW_PATTERN,
});

export const TEST_PLAN_JSON_SCHEMA = Object.freeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://diffguard.local/schemas/test-plan-v1.json',
  title: 'DiffGuard TestPlan v1',
  'x-maxUtf8Bytes': TEST_PLAN_LIMITS.planBytes,
  'x-maxNodes': TEST_PLAN_LIMITS.nodes,
  'x-maxDepth': TEST_PLAN_LIMITS.depth,
  type: 'object',
  additionalProperties: false,
  required: ['version', 'items', 'generatedArtifacts', 'gaps'],
  properties: {
    version: { const: 1 },
    items: {
      type: 'array', minItems: 1, maxItems: TEST_PLAN_LIMITS.items,
      items: {
        ...strictObject({
          id: { type: 'string', pattern: '^[A-Z][A-Z0-9-]{2,63}$' },
          title: nonBlankString(512),
          comparison: { enum: ['head-only', 'base-head'] },
          risk: strictObject({
            level: { enum: ['low', 'medium', 'high'] },
            reason: nonBlankString(4096),
          }, ['level', 'reason']),
          source: nonBlankString(4096),
          oracle: nonBlankString(8192),
          evidence: {
            type: 'array', maxItems: 32,
            items: {
              oneOf: [
                { enum: evidenceKinds },
                strictObject({
                  kind: { enum: evidenceKinds },
                  description: nonBlankString(2048),
                }, ['kind', 'description']),
              ],
            },
          },
          timeoutMs: { type: 'integer', minimum: 100, maximum: 1_800_000 },
          action: {
            oneOf: [
              { $ref: '#/$defs/nativeAction' },
              { $ref: '#/$defs/httpAction' },
              { $ref: '#/$defs/browserAction' },
              { $ref: '#/$defs/mockAction' },
            ],
            discriminator: {
              propertyName: 'kind',
              mapping: {
                native: '#/$defs/nativeAction', http: '#/$defs/httpAction',
                browser: '#/$defs/browserAction', mock: '#/$defs/mockAction',
              },
            },
          },
        }, ['id', 'title', 'comparison', 'risk', 'source', 'oracle', 'evidence', 'timeoutMs', 'action']),
      },
    },
    generatedArtifacts: {
      type: 'array', maxItems: TEST_PLAN_LIMITS.generatedArtifacts,
      'x-maxAggregateUtf8Bytes': TEST_PLAN_LIMITS.totalArtifactBytes,
      items: { $ref: '#/$defs/generatedArtifact' },
    },
    gaps: { type: 'array', maxItems: 100, items: { $ref: '#/$defs/gap' } },
  },
  $defs: {
    command: strictObject({
      bin: nonBlankString(256),
      args: { type: 'array', maxItems: TEST_PLAN_LIMITS.commandArgs, items: { type: 'string', maxLength: 4096 } },
      cwd: { type: 'string', maxLength: 4096 },
      envKeys: { type: 'array', maxItems: 64, items: { type: 'string', pattern: '^[A-Za-z_][A-Za-z0-9_]{0,127}$' } },
    }, ['bin', 'args', 'cwd', 'envKeys']),
    locator: strictObject({
      by: { enum: ['role', 'text', 'label', 'placeholder', 'testId', 'css'] },
      value: nonBlankString(4096),
      name: nonBlankString(4096),
    }, ['by', 'value']),
    jsonPointer: {
      type: 'string',
      maxLength: 2048,
      pattern: '^(?:/(?=[^/]{0,256}(?:/|$))(?:[^/~\\u0000-\\u001F\\u007F]|~[01]){0,256}){0,64}$',
      not: { pattern: '(?:^|/)(?:__proto__|prototype|constructor)(?:/|$)' },
    },
    jsonValue: {
      anyOf: [
        { type: 'null' }, { type: 'boolean' }, { type: 'number' },
        { type: 'string', maxLength: TEST_PLAN_LIMITS.stringCharacters },
        { type: 'array', maxItems: TEST_PLAN_LIMITS.jsonCollectionItems, items: { $ref: '#/$defs/jsonValue' } },
        {
          type: 'object', maxProperties: TEST_PLAN_LIMITS.jsonCollectionItems,
          propertyNames: {
            maxLength: TEST_PLAN_LIMITS.jsonKeyCharacters,
            not: { enum: ['__proto__', 'prototype', 'constructor'] },
          },
          additionalProperties: { $ref: '#/$defs/jsonValue' },
        },
      ],
    },
    headers: {
      type: 'object', maxProperties: 64,
      propertyNames: {
        minLength: 1, maxLength: 256, pattern: "^[!#$%&'*+\\-.^_`|~0-9A-Za-z]+$",
        not: { enum: ['__proto__', 'prototype', 'constructor'] },
      },
      additionalProperties: { type: 'string', maxLength: 4096, pattern: '^[^\\u0000\\r\\n]*$' },
    },
    jsonAssertion: {
      oneOf: [
        strictObject({ kind: { const: 'jsonEquals' }, path: { $ref: '#/$defs/jsonPointer' }, equals: { $ref: '#/$defs/jsonValue' } }, ['kind', 'path', 'equals']),
        {
          ...strictObject({ kind: { const: 'jsonNumberRange' }, path: { $ref: '#/$defs/jsonPointer' }, min: { type: 'number' }, max: { type: 'number' } }, ['kind', 'path']),
          anyOf: [{ required: ['min'] }, { required: ['max'] }],
        },
        strictObject({ kind: { const: 'jsonContains' }, path: { $ref: '#/$defs/jsonPointer' }, value: { $ref: '#/$defs/jsonValue' } }, ['kind', 'path', 'value']),
        strictObject({ kind: { const: 'jsonRequiredKeys' }, path: { $ref: '#/$defs/jsonPointer' }, keys: { type: 'array', minItems: 1, maxItems: 64, items: nonBlankString(256) } }, ['kind', 'path', 'keys']),
      ],
    },
    browserStep: {
      oneOf: [
        strictObject({ op: { const: 'goto' }, path: nonBlankString(4096) }, ['op', 'path']),
        strictObject({ op: { const: 'click' }, locator: { $ref: '#/$defs/locator' } }, ['op', 'locator']),
        strictObject({ op: { const: 'fill' }, locator: { $ref: '#/$defs/locator' }, value: { type: 'string', maxLength: TEST_PLAN_LIMITS.stringCharacters } }, ['op', 'locator', 'value']),
        strictObject({ op: { const: 'assertVisible' }, locator: { $ref: '#/$defs/locator' } }, ['op', 'locator']),
        strictObject({ op: { const: 'assertHidden' }, locator: { $ref: '#/$defs/locator' } }, ['op', 'locator']),
        strictObject({ op: { const: 'assertText' }, locator: { $ref: '#/$defs/locator' }, value: { type: 'string', maxLength: TEST_PLAN_LIMITS.stringCharacters } }, ['op', 'locator', 'value']),
        strictObject({
          op: { const: 'assertRequestJson' },
          urlPattern: nonBlankString(4096),
          path: { $ref: '#/$defs/jsonPointer' }, equals: { $ref: '#/$defs/jsonValue' },
        }, ['op', 'urlPattern', 'path', 'equals']),
      ],
    },
    routeMock: strictObject({
      urlPattern: nonBlankString(4096),
      method: { enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] },
      status: { type: 'integer', minimum: 100, maximum: 599 },
      headers: { $ref: '#/$defs/headers' }, body: { $ref: '#/$defs/jsonValue' },
    }, ['urlPattern', 'status']),
    nativeAction: strictObject({
      kind: { const: 'native' }, command: { $ref: '#/$defs/command' },
      expectedExitCode: { type: 'integer', minimum: 0, maximum: 255 },
    }, ['kind', 'command', 'expectedExitCode']),
    httpAction: strictObject({
      kind: { const: 'http' }, method: { enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] },
      url: absoluteHttpUrl(8192), headers: { $ref: '#/$defs/headers' },
      body: { $ref: '#/$defs/jsonValue' },
      assertions: {
        type: 'array', minItems: 1, maxItems: 64,
        items: { oneOf: [{ ...strictObject({ kind: { const: 'status' }, equals: { type: 'integer', minimum: 100, maximum: 599 } }, ['kind', 'equals']) }, { $ref: '#/$defs/jsonAssertion' }] },
      },
    }, ['kind', 'method', 'url', 'assertions']),
    browserAction: strictObject({
      kind: { const: 'browser' }, baseUrl: absoluteHttpUrl(8192),
      start: { $ref: '#/$defs/command' },
      routeMocks: { type: 'array', maxItems: TEST_PLAN_LIMITS.routeMocks, items: { $ref: '#/$defs/routeMock' } },
      steps: { type: 'array', minItems: 1, maxItems: TEST_PLAN_LIMITS.browserSteps, items: { $ref: '#/$defs/browserStep' } },
    }, ['kind', 'baseUrl', 'routeMocks', 'steps']),
    mockAction: strictObject({
      kind: { const: 'mock' }, journalUrl: absoluteHttpUrl(8192),
      request: strictObject({
        method: { enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] },
        path: nonBlankString(4096), body: { $ref: '#/$defs/jsonValue' },
      }, ['method', 'path']),
      assertions: {
        ...strictObject({
        count: strictObject({
          min: { type: 'integer', minimum: 0, maximum: TEST_PLAN_LIMITS.mockRequestCount },
          max: { type: 'integer', minimum: 0, maximum: TEST_PLAN_LIMITS.mockRequestCount },
        }, ['min']),
        body: { type: 'array', minItems: 1, maxItems: 64, items: { $ref: '#/$defs/jsonAssertion' } },
        }, []),
        anyOf: [
          { required: ['body'] },
          {
            required: ['count'],
            properties: {
              count: {
                anyOf: [
                  { required: ['max'] },
                  { required: ['min'], properties: { min: { minimum: 1 } } },
                ],
              },
            },
          },
        ],
      },
    }, ['kind', 'journalUrl', 'request', 'assertions']),
    generatedArtifact: strictObject({
      relativePath: {
        type: 'string', minLength: 1, maxLength: 4096,
        pattern: '^(?!/)(?!.*(?:^|/)(?:\\.{1,2})(?:/|$))(?!.*//)(?!.*[^/]{256})[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)*$',
      },
      content: { type: 'string', maxLength: TEST_PLAN_LIMITS.artifactBytes, 'x-maxUtf8Bytes': TEST_PLAN_LIMITS.artifactBytes },
      purpose: { enum: ['test', 'fixture', 'mock'] },
    }, ['relativePath', 'content', 'purpose']),
    gap: strictObject({
      code: nonBlankString(256),
      detail: nonBlankString(4096),
      severity: { enum: ['blocking', 'warning'] },
    }, ['code', 'detail']),
  },
} as const);
