import { z } from 'zod';
import { stringifyCanonicalJson } from '../runtime/canonicalJson.js';

export const TEST_PLAN_LIMITS = Object.freeze({
  items: 50,
  generatedArtifacts: 20,
  artifactBytes: 256 * 1024,
  totalArtifactBytes: 512 * 1024,
  planBytes: 1024 * 1024,
  nodes: 10_000,
  depth: 24,
  stringCharacters: 32_768,
  commandArgs: 128,
  browserSteps: 100,
  routeMocks: 50,
  jsonCollectionItems: 256,
  jsonKeyCharacters: 8_192,
  jsonKeyBytes: 16_384,
  mockRequestCount: 10_000,
  untrustedArrayLength: 512,
});

// Unicode White_Space code points (plus BOM) and every ASCII control/DEL are
// enumerated so Zod and the portable JSON Schema pattern share exact raw-text semantics.
export const ABSOLUTE_HTTP_URL_RAW_PATTERN = [
  '^[Hh][Tt][Tt][Pp][Ss]?://[^',
  '\\u0000-\\u0020\\u007F\\u0085\\u00A0\\u1680\\u2000-\\u200A',
  '\\u2028\\u2029\\u202F\\u205F\\u3000\\uFEFF]+$',
].join('');
const absoluteHttpUrlRawPattern = new RegExp(ABSOLUTE_HTTP_URL_RAW_PATTERN);

const nonEmptyText = (maximum: number) => z.string().min(1).max(maximum).superRefine((value, context) => {
  if (value !== value.trim()) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'String must not contain leading or trailing whitespace.' });
  }
});
const absoluteHttpUrl = (maximum: number) => z.string().min(1).max(maximum).superRefine((value, context) => {
  if (!absoluteHttpUrlRawPattern.test(value)) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'URL must be raw HTTP(S) text without whitespace or control characters.' });
    return;
  }
  try {
    if (!['http:', 'https:'].includes(new URL(value).protocol)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'URL must be an absolute HTTP(S) URL.' });
    }
  } catch {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'URL must be an absolute HTTP(S) URL.' });
  }
});
const boundedString = z.string().max(TEST_PLAN_LIMITS.stringCharacters);
const generatedPathSchema = z.string().min(1).max(4_096)
  .regex(/^[A-Za-z0-9._/-]+$/, 'Generated artifact paths must use portable ASCII characters.')
  .superRefine((value, context) => {
    const segments = value.split('/');
    if (segments.some((segment) => !segment || segment === '.' || segment === '..' || segment.length > 255)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'Generated artifact path segments are invalid.' });
    }
  });
const jsonPointerSchema = z.string().max(2_048).superRefine((value, context) => {
  if (/[\u0000-\u001f\u007f]/.test(value) || (value !== '' && !value.startsWith('/'))) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'JSON assertion path must be an RFC6901 pointer.' });
    return;
  }
  const segments = value === '' ? [] : value.slice(1).split('/');
  if (segments.length > 64) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'JSON pointer segment limit exceeded.' });
    return;
  }
  for (const segment of segments) {
    if (segment.length > 256 || /~(?![01])/.test(segment)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'JSON pointer segment is invalid.' });
      continue;
    }
    const decoded = segment.replaceAll('~1', '/').replaceAll('~0', '~');
    if (decoded === '__proto__' || decoded === 'prototype' || decoded === 'constructor') {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'JSON pointer contains a prototype-sensitive segment.' });
    }
  }
});
const envKey = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/);
const httpMethod = z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
const machineEvidenceKind = z.enum([
  'process-exit',
  'process-output',
  'http-request',
  'http-response',
  'browser-request',
  'browser-screenshot',
  'browser-trace',
  'mock-journal',
  'native-exit',
  'native-stdout',
  'http-status',
  'http-json',
  'browser-dom',
  'mock-count',
  'mock-body',
]);

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() => z.union([
  z.null(),
  z.boolean(),
  z.number().finite(),
  boundedString,
  z.array(jsonValueSchema).max(TEST_PLAN_LIMITS.jsonCollectionItems),
  z.record(jsonValueSchema).superRefine((value, context) => {
    if (Object.keys(value).length > TEST_PLAN_LIMITS.jsonCollectionItems) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'JSON object property limit exceeded.' });
    }
  }),
]));

export const COMMAND_SCHEMA = z.object({
  bin: nonEmptyText(256),
  args: z.array(z.string().max(4_096)).max(TEST_PLAN_LIMITS.commandArgs),
  cwd: z.string().max(4_096),
  envKeys: z.array(envKey).max(64),
}).strict();

export const LOCATOR_SCHEMA = z.object({
  by: z.enum(['role', 'text', 'label', 'placeholder', 'testId', 'css']),
  value: nonEmptyText(4_096),
  name: nonEmptyText(4_096).optional(),
}).strict();

const statusAssertionSchema = z.object({
  kind: z.literal('status'),
  equals: z.number().int().min(100).max(599),
}).strict();
const jsonEqualsAssertionSchema = z.object({
  kind: z.literal('jsonEquals'),
  path: jsonPointerSchema,
  equals: jsonValueSchema,
}).strict();
const jsonNumberRangeAssertionSchema = z.object({
  kind: z.literal('jsonNumberRange'),
  path: jsonPointerSchema,
  min: z.number().finite().optional(),
  max: z.number().finite().optional(),
}).strict().refine((value) => value.min !== undefined || value.max !== undefined, {
  message: 'A JSON number range requires min or max.',
}).refine((value) => value.min === undefined || value.max === undefined || value.min <= value.max, {
  message: 'A JSON number range minimum must not exceed its maximum.',
});
const jsonContainsAssertionSchema = z.object({
  kind: z.literal('jsonContains'),
  path: jsonPointerSchema,
  value: jsonValueSchema,
}).strict();
const jsonRequiredKeysAssertionSchema = z.object({
  kind: z.literal('jsonRequiredKeys'),
  path: jsonPointerSchema,
  keys: z.array(nonEmptyText(256)).min(1).max(64),
}).strict();

export const JSON_ASSERTION_SCHEMA = z.union([
  jsonEqualsAssertionSchema,
  jsonNumberRangeAssertionSchema,
  jsonContainsAssertionSchema,
  jsonRequiredKeysAssertionSchema,
]);

export const BROWSER_STEP_SCHEMA = z.discriminatedUnion('op', [
  z.object({ op: z.literal('goto'), path: nonEmptyText(4_096) }).strict(),
  z.object({ op: z.literal('click'), locator: LOCATOR_SCHEMA }).strict(),
  z.object({ op: z.literal('fill'), locator: LOCATOR_SCHEMA, value: boundedString }).strict(),
  z.object({ op: z.literal('assertVisible'), locator: LOCATOR_SCHEMA }).strict(),
  z.object({ op: z.literal('assertHidden'), locator: LOCATOR_SCHEMA }).strict(),
  z.object({ op: z.literal('assertText'), locator: LOCATOR_SCHEMA, value: boundedString }).strict(),
  z.object({
    op: z.literal('assertRequestJson'),
    urlPattern: nonEmptyText(4_096),
    path: jsonPointerSchema,
    equals: jsonValueSchema,
  }).strict(),
]);

const headerNameSchema = z.string().min(1).max(256)
  .regex(/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/, 'HTTP header names must use RFC 9110 token syntax.');
const headerValueSchema = z.string().max(4_096)
  .regex(/^[^\u0000\r\n]*$/, 'HTTP header values must not contain NUL, CR, or LF.');
const headersSchema = z.record(headerNameSchema, headerValueSchema).superRefine((headers, context) => {
  if (Object.keys(headers).length > 64) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'HTTP header count limit exceeded.' });
  }
});

const routeMockSchema = z.object({
  urlPattern: nonEmptyText(4_096),
  method: httpMethod.optional(),
  status: z.number().int().min(100).max(599),
  headers: headersSchema.optional(),
  body: jsonValueSchema.optional(),
}).strict();

const nativeActionSchema = z.object({
  kind: z.literal('native'),
  command: COMMAND_SCHEMA,
  expectedExitCode: z.number().int().min(0).max(255),
}).strict();

const httpActionSchema = z.object({
  kind: z.literal('http'),
  method: httpMethod,
  url: absoluteHttpUrl(8_192),
  headers: headersSchema.optional(),
  body: jsonValueSchema.optional(),
  assertions: z.array(z.union([statusAssertionSchema, JSON_ASSERTION_SCHEMA])).min(1).max(64),
}).strict();

const browserActionSchema = z.object({
  kind: z.literal('browser'),
  baseUrl: absoluteHttpUrl(8_192),
  start: COMMAND_SCHEMA.optional(),
  routeMocks: z.array(routeMockSchema).max(TEST_PLAN_LIMITS.routeMocks),
  steps: z.array(BROWSER_STEP_SCHEMA).min(1).max(TEST_PLAN_LIMITS.browserSteps),
}).strict();

const mockActionSchema = z.object({
  kind: z.literal('mock'),
  journalUrl: absoluteHttpUrl(8_192),
  request: z.object({
    method: httpMethod,
    path: nonEmptyText(4_096),
    body: jsonValueSchema.optional(),
  }).strict(),
  assertions: z.object({
    count: z.object({
      min: z.number().finite().int().safe().nonnegative().max(TEST_PLAN_LIMITS.mockRequestCount),
      max: z.number().finite().int().safe().nonnegative().max(TEST_PLAN_LIMITS.mockRequestCount).optional(),
    }).strict().refine((value) => value.max === undefined || value.min <= value.max, {
      message: 'A mock request-count range minimum must not exceed its maximum.',
    }).optional(),
    body: z.array(JSON_ASSERTION_SCHEMA).min(1).max(64).optional(),
  }).strict()
    .refine((value) => value.count !== undefined || value.body !== undefined, {
      message: 'Mock assertions require count or body checks.',
    })
    .refine((value) => value.body !== undefined || value.count?.max !== undefined || (value.count?.min ?? 0) > 0, {
      message: 'Mock assertions require a substantive count or body oracle.',
    }),
}).strict();

export const TEST_ACTION_SCHEMA = z.discriminatedUnion('kind', [
  nativeActionSchema,
  httpActionSchema,
  browserActionSchema,
  mockActionSchema,
]);

const evidenceRequirementSchema = z.union([
  machineEvidenceKind,
  z.object({
    kind: machineEvidenceKind,
    description: nonEmptyText(2_048),
  }).strict(),
]);

export const GENERATED_ARTIFACT_SCHEMA = z.object({
  relativePath: generatedPathSchema,
  content: z.string().refine(
    (value) => Buffer.byteLength(value, 'utf8') <= TEST_PLAN_LIMITS.artifactBytes,
    'Generated artifact size limit exceeded.',
  ),
  purpose: z.enum(['test', 'fixture', 'mock']),
}).strict();

export const GENERATED_ARTIFACTS_SCHEMA = z.preprocess(
  normalizeUntrustedPlan,
  z.array(GENERATED_ARTIFACT_SCHEMA).max(TEST_PLAN_LIMITS.generatedArtifacts).superRefine((artifacts, context) => {
    const totalBytes = artifacts.reduce((total, artifact) => total + Buffer.byteLength(artifact.content, 'utf8'), 0);
    if (totalBytes > TEST_PLAN_LIMITS.totalArtifactBytes) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'Generated artifact aggregate size limit exceeded.' });
    }
  }),
);

const testPlanItemSchema = z.object({
  id: z.string().regex(/^[A-Z][A-Z0-9-]{2,63}$/),
  title: nonEmptyText(512),
  comparison: z.enum(['head-only', 'base-head']),
  risk: z.object({
    level: z.enum(['low', 'medium', 'high']),
    reason: nonEmptyText(4_096),
  }).strict(),
  source: nonEmptyText(4_096),
  oracle: nonEmptyText(8_192),
  evidence: z.array(evidenceRequirementSchema).max(32),
  timeoutMs: z.number().finite().int().min(100).max(30 * 60_000),
  action: TEST_ACTION_SCHEMA,
}).strict();

const planGapSchema = z.object({
  code: nonEmptyText(256),
  detail: nonEmptyText(4_096),
  severity: z.enum(['blocking', 'warning']).optional(),
}).strict();

const testPlanBodySchema = z.object({
  version: z.literal(1),
  // An empty plan is valid only as a bounded, blocking fallback when neither
  // the runtime nor repository scanner can supply an executable action.
  items: z.array(testPlanItemSchema).min(0).max(TEST_PLAN_LIMITS.items),
  generatedArtifacts: z.array(GENERATED_ARTIFACT_SCHEMA).max(TEST_PLAN_LIMITS.generatedArtifacts),
  gaps: z.array(planGapSchema).max(100),
}).strict().superRefine((plan, context) => {
  const totalArtifactBytes = plan.generatedArtifacts.reduce(
    (total, artifact) => total + Buffer.byteLength(artifact.content, 'utf8'),
    0,
  );
  if (totalArtifactBytes > TEST_PLAN_LIMITS.totalArtifactBytes) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'Generated artifact aggregate size limit exceeded.' });
  }
});

export const TEST_PLAN_SCHEMA = z.preprocess(normalizeUntrustedPlan, testPlanBodySchema);

export type CommandSpec = z.infer<typeof COMMAND_SCHEMA>;
export type TestAction = z.infer<typeof TEST_ACTION_SCHEMA>;
export type TestPlanItem = z.infer<typeof testPlanItemSchema>;
export type GeneratedArtifact = z.infer<typeof GENERATED_ARTIFACT_SCHEMA>;
export type TestPlan = z.infer<typeof TEST_PLAN_SCHEMA>;

function normalizeUntrustedPlan(value: unknown): unknown {
  assertBoundedPlainData(value);
  try {
    const canonical = stringifyCanonicalJson(value);
    if (Buffer.byteLength(canonical, 'utf8') > TEST_PLAN_LIMITS.planBytes) {
      throw new Error('TestPlan size limit exceeded.');
    }
    return JSON.parse(canonical) as unknown;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('TestPlan ')) throw error;
    throw new Error('TestPlan must contain canonical plain JSON data.');
  }
}

function assertBoundedPlainData(root: unknown): void {
  const stack: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 0 }];
  const visited = new WeakSet<object>();
  let nodes = 0;
  let stringBytes = 0;
  while (stack.length > 0) {
    const current = stack.pop() as { value: unknown; depth: number };
    nodes += 1;
    if (nodes > TEST_PLAN_LIMITS.nodes) throw new Error('TestPlan node limit exceeded.');
    if (current.depth > TEST_PLAN_LIMITS.depth) throw new Error('TestPlan nesting depth limit exceeded.');
    if (typeof current.value === 'string') {
      stringBytes += Buffer.byteLength(current.value, 'utf8');
      if (stringBytes > TEST_PLAN_LIMITS.planBytes) throw new Error('TestPlan size limit exceeded.');
      continue;
    }
    if (current.value === null || typeof current.value !== 'object') continue;
    if (visited.has(current.value)) throw new Error('TestPlan aliases and cycles are not supported.');
    visited.add(current.value);
    const prototype = Object.getPrototypeOf(current.value);
    if (Array.isArray(current.value)) {
      if (prototype !== Array.prototype) throw new Error('TestPlan arrays must use the standard prototype.');
      assertBoundedDenseArray(current.value);
    } else if (prototype !== Object.prototype && prototype !== null) {
      throw new Error('TestPlan objects must be plain objects without custom prototypes.');
    }
    for (const key of Reflect.ownKeys(current.value)) {
      if (typeof key !== 'string') throw new Error('TestPlan symbol keys are not supported.');
      if (key.length > TEST_PLAN_LIMITS.jsonKeyCharacters) {
        throw new Error('TestPlan JSON property key character limit exceeded.');
      }
      const keyBytes = Buffer.byteLength(key, 'utf8');
      if (keyBytes > TEST_PLAN_LIMITS.jsonKeyBytes) {
        throw new Error('TestPlan JSON property key byte limit exceeded.');
      }
      stringBytes += keyBytes;
      if (stringBytes > TEST_PLAN_LIMITS.planBytes) throw new Error('TestPlan size limit exceeded.');
      if (key === '__proto__' || key === 'prototype' || key === 'constructor') {
        throw new Error('TestPlan contains an unsafe object key.');
      }
      if (Array.isArray(current.value) && key === 'length') continue;
      const descriptor = Object.getOwnPropertyDescriptor(current.value, key);
      if (!descriptor?.enumerable || !('value' in descriptor)) {
        throw new Error('TestPlan accessors and hidden properties are not supported.');
      }
      stack.push({ value: descriptor.value, depth: current.depth + 1 });
    }
  }
}

function assertBoundedDenseArray(value: unknown[]): void {
  const lengthDescriptor = Object.getOwnPropertyDescriptor(value, 'length');
  if (!lengthDescriptor || !('value' in lengthDescriptor) || !Number.isSafeInteger(lengthDescriptor.value)) {
    throw new Error('TestPlan array length is invalid.');
  }
  const length = lengthDescriptor.value as number;
  if (length > TEST_PLAN_LIMITS.untrustedArrayLength) throw new Error('TestPlan array length limit exceeded.');
  const keys = Reflect.ownKeys(value);
  let elements = 0;
  for (const key of keys) {
    if (key === 'length') continue;
    if (typeof key !== 'string' || !/^(?:0|[1-9][0-9]*)$/.test(key)) {
      throw new Error('TestPlan arrays cannot contain extra properties.');
    }
    const index = Number(key);
    if (!Number.isSafeInteger(index) || index < 0 || index >= length) {
      throw new Error('TestPlan array index is invalid.');
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !('value' in descriptor)) {
      throw new Error('TestPlan array accessors are not supported.');
    }
    elements += 1;
  }
  if (elements !== length) throw new Error('TestPlan sparse arrays are not supported.');
}
