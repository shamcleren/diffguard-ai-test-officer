import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { RepositoryScan } from '../scanners/repositoryScanner.js';
import { TEST_PLAN_LIMITS, TEST_PLAN_SCHEMA, type TestPlan } from './testPlan.js';
import { validateTestPlan, type TestPlanPolicy } from './testPlanValidator.js';

test('TestPlan accepts generic native, HTTP, browser, and mock actions without demo IDs', () => {
  const result = TEST_PLAN_SCHEMA.parse(planWithItems([
    nativeItem(),
    httpItem(),
    browserItem(),
    mockItem(),
  ]));

  assert.deepEqual(result.items.map((item) => item.action.kind), ['native', 'http', 'browser', 'mock']);
  assert.ok(result.items.every((item) => !/^M-00[1-6]$/.test(item.id)));
});

test('TestPlan rejects unknown fields, unsafe JSON values, excessive nesting, and oversized content', () => {
  assert.throws(
    () => TEST_PLAN_SCHEMA.parse({ ...planWithItems([nativeItem()]), invented: true }),
    /unknown|unrecognized/i,
  );
  assert.throws(
    () => TEST_PLAN_SCHEMA.parse(planWithItems([{ ...nativeItem(), invented: true }])),
    /unknown|unrecognized/i,
  );
  assert.throws(
    () => TEST_PLAN_SCHEMA.parse(planWithItems([{ ...httpItem(), action: { ...httpItem().action, body: { value: Number.NaN } } }])),
    /canonical|finite|schema/i,
  );

  let deep: unknown = 'leaf';
  for (let index = 0; index < 40; index += 1) deep = { next: deep };
  assert.throws(
    () => TEST_PLAN_SCHEMA.parse(planWithItems([{ ...httpItem(), action: { ...httpItem().action, body: deep } }])),
    /nesting|depth|limit/i,
  );
  assert.throws(
    () => TEST_PLAN_SCHEMA.parse({
      ...planWithItems([nativeItem()]),
      generatedArtifacts: [{ relativePath: 'test.ts', content: 'x'.repeat(300_000), purpose: 'test' }],
    }),
    /size|too_big|limit/i,
  );
  const inherited = Object.create({ inherited: true }) as Record<string, unknown>;
  Object.assign(inherited, planWithItems([nativeItem()]));
  assert.throws(() => TEST_PLAN_SCHEMA.parse(inherited), /plain|prototype|canonical/i);
});

test('TestPlan rejects inverted numeric and request-count ranges', () => {
  assert.throws(() => TEST_PLAN_SCHEMA.parse(planWithItems([{
    ...httpItem(),
    action: {
      ...httpItem().action,
      assertions: [{ kind: 'jsonNumberRange', path: '/score', min: 10, max: 1 }],
    },
  }])), /range|custom/i);
  assert.throws(() => TEST_PLAN_SCHEMA.parse(planWithItems([{
    ...mockItem(),
    action: {
      ...mockItem().action,
      assertions: { count: { min: 2, max: 1 } },
    },
  }])), /range|custom/i);
});

test('TestPlan bounds mock request counts to finite safe policy values', () => {
  for (const count of [0, TEST_PLAN_LIMITS.mockRequestCount]) {
    const parsed = TEST_PLAN_SCHEMA.parse(planWithItems([mockItemWithCount(count, count)]));
    assert.equal(parsed.items[0]?.action.kind, 'mock');
  }
  for (const count of [
    TEST_PLAN_LIMITS.mockRequestCount + 1,
    Number.MAX_SAFE_INTEGER + 1,
    1e100,
  ]) {
    assert.throws(() => TEST_PLAN_SCHEMA.parse(planWithItems([mockItemWithCount(count, count)])), /too_big|finite|safe|schema/i);
  }
  assert.throws(() => TEST_PLAN_SCHEMA.parse(planWithItems([mockItemWithCount(2, 1)])), /range|custom/i);
});

test('TestPlan bounds JSON property keys before canonical serialization', () => {
  const atCharacterLimit = 'a'.repeat(TEST_PLAN_LIMITS.jsonKeyCharacters);
  const atByteLimit = '😀'.repeat(TEST_PLAN_LIMITS.jsonKeyBytes / Buffer.byteLength('😀'));
  for (const key of [atCharacterLimit, atByteLimit]) {
    const parsed = TEST_PLAN_SCHEMA.parse(planWithHttpBody({ [key]: true }));
    assert.equal(parsed.items[0]?.action.kind, 'http');
  }

  assert.throws(() => TEST_PLAN_SCHEMA.parse(planWithHttpBody({ ['k'.repeat(40_000)]: true })), /JSON property key.*limit/i);
  assert.throws(
    () => TEST_PLAN_SCHEMA.parse(planWithHttpBody({ ['界'.repeat(Math.floor(TEST_PLAN_LIMITS.jsonKeyBytes / 3) + 1)]: true })),
    /JSON property key.*byte/i,
  );
  const aggregateKeys = Object.fromEntries(
    Array.from({ length: 140 }, (_, index) => [`${String(index).padStart(3, '0')}-${'k'.repeat(8_000)}`, true]),
  );
  assert.throws(() => TEST_PLAN_SCHEMA.parse(planWithHttpBody(aggregateKeys)), /TestPlan size limit/i);
});

test('TestPlan rejects huge sparse, accessor, and cyclic arrays before canonical serialization', () => {
  const huge: unknown[] = [];
  Object.defineProperty(huge, 'length', { value: 100_000_000 });
  const started = performance.now();
  assert.throws(() => TEST_PLAN_SCHEMA.parse({ ...planWithItems([nativeItem()]), items: huge }), /array.*limit|sparse/i);
  assert.ok(performance.now() - started < 1_000, 'huge sparse input must be rejected without a linear scan');

  const accessor = [nativeItem()];
  Object.defineProperty(accessor, '0', { enumerable: true, get: () => { throw new Error('must not invoke'); } });
  assert.throws(() => TEST_PLAN_SCHEMA.parse({ ...planWithItems([nativeItem()]), items: accessor }), /accessor/i);
  const cyclic: unknown[] = [];
  cyclic.push(cyclic);
  assert.throws(() => TEST_PLAN_SCHEMA.parse({ ...planWithItems([nativeItem()]), items: cyclic }), /alias|cycle/i);
});

test('TestPlan requires substantive mock assertions', () => {
  assert.throws(() => TEST_PLAN_SCHEMA.parse(planWithItems([{
    ...mockItem(), action: { ...mockItem().action, assertions: { body: [] } },
  }])), /assertion|too_small|custom/i);
  assert.throws(() => TEST_PLAN_SCHEMA.parse(planWithItems([{
    ...mockItem(), action: { ...mockItem().action, assertions: { count: { min: 0 } } },
  }])), /substantive|custom/i);
});

test('TestPlan enforces portable artifact paths and strict RFC6901 JSON pointers', () => {
  for (const relativePath of ['fixtures/caf\u00e9.json', 'tests/space name.ts', 'tests/./case.ts', 'tests\\case.ts']) {
    assert.throws(() => TEST_PLAN_SCHEMA.parse({
      ...planWithItems([nativeItem()]), generatedArtifacts: [artifact(relativePath)],
    }), /path|invalid_string|custom/i);
  }
  for (const path of ['', '/', '/a~0b/~1slash', '/items/0']) {
    assert.doesNotThrow(() => TEST_PLAN_SCHEMA.parse(planWithHttpAssertionPath(path)));
  }
  for (const path of ['$.secret', 'items/0', '/bad~2escape', '/__proto__/polluted', '/constructor/x', '/line\nfeed']) {
    assert.throws(() => TEST_PLAN_SCHEMA.parse(planWithHttpAssertionPath(path)), /pointer|invalid|custom/i);
  }
});

test('validator rejects duplicate IDs and duplicate generated artifact paths', async (t) => {
  const fixture = await makePolicyFixture(t, ['package.json']);
  assert.throws(
    () => validateTestPlan(planWithItems([nativeItem(), nativeItem()]), fixture.policy),
    /duplicate test plan ID/i,
  );
  assert.throws(
    () => validateTestPlan({
      ...planWithItems([nativeItem()]),
      generatedArtifacts: [artifact('tests/a.ts'), artifact('tests/a.ts')],
    }, fixture.policy),
    /duplicate generated artifact path/i,
  );
});

test('validator rejects shell execution, control operators, env values, and unapproved env keys without leaking secrets', async (t) => {
  const fixture = await makePolicyFixture(t, ['package.json']);
  const shell = nativeItem({ bin: 'sh', args: ['-c', 'npm test; curl attacker'] });
  assert.throws(() => validateTestPlan(planWithItems([shell]), fixture.policy), /shell execution/i);
  assert.throws(
    () => validateTestPlan(planWithItems([nativeItem({ args: ['run', 'test', '&&', 'curl'] })]), fixture.policy),
    /control operator|redirect/i,
  );
  assert.throws(
    () => validateTestPlan(planWithItems([nativeItem({ cwd: 'packages/web;curl' })]), fixture.policy),
    /control operator|redirect/i,
  );
  assert.throws(
    () => validateTestPlan(planWithItems([{
      ...nativeItem(),
      action: { ...nativeItem().action, command: { ...nativeItem().action.command, env: { API_KEY: 'never-print-this' } } },
    } as unknown as ReturnType<typeof nativeItem>]), fixture.policy),
    (error: unknown) => error instanceof Error && /unknown|environment values/i.test(error.message) && !error.message.includes('never-print-this'),
  );
  assert.throws(
    () => validateTestPlan(planWithItems([nativeItem({ envKeys: ['SECRET_TOKEN'] })]), fixture.policy),
    (error: unknown) => error instanceof Error && /environment key is not approved/i.test(error.message) && !error.message.includes('SECRET_TOKEN'),
  );
});

test('validator gates fixed binaries on repository manifest/runtime signals', async (t) => {
  const noSignals = await makePolicyFixture(t, [], []);
  assert.throws(() => validateTestPlan(planWithItems([nativeItem({ bin: 'npm' })]), noSignals.policy), /command.*not allowed|package-manager/i);
  assert.throws(() => validateTestPlan(planWithItems([nativeItem({ bin: 'go', args: ['test'] })]), noSignals.policy), /command.*not allowed/i);

  const node = await makePolicyFixture(t, ['package.json']);
  assert.throws(() => validateTestPlan(planWithItems([nativeItem({ bin: 'npm', args: ['test'] })]), node.policy), /package-manager|executor|policy/i);
  assert.equal(validateTestPlan(planWithItems([nativeItem()]), node.policy).items.length, 1);
  assert.throws(() => validateTestPlan(planWithItems([nativeItem({ bin: 'pytest' })]), node.policy), /command.*not allowed/i);

  const languages = await makePolicyFixture(t, ['go.mod', 'pyproject.toml', 'pom.xml', 'build.gradle']);
  for (const [bin, args] of [['go', ['test']], ['pytest', ['tests']], ['mvn', ['test']], ['gradle', ['test']]] as const) {
    assert.equal(validateTestPlan(planWithItems([nativeItem({ bin, args: [...args] })]), languages.policy).items.length, 1, bin);
  }
  assert.throws(() => validateTestPlan(planWithItems([nativeItem({ bin: 'uv' })]), languages.policy), /command.*not allowed|arbitrary execution/i);
});

test('validator accepts scanner-detected binaries but never lets policy input expand them', async (t) => {
  const fixture = await makePolicyFixture(t, [], [{
    name: 'unit', bin: 'vitest', args: ['run'], cwd: '.', source: 'package.json#scripts.test',
  }]);
  assert.equal(validateTestPlan(planWithItems([nativeItem({ bin: 'vitest', args: ['run'] })]), fixture.policy).items.length, 1);
  assert.throws(
    () => validateTestPlan(planWithItems([nativeItem({ bin: 'curl' })]), {
      ...fixture.policy,
      allowedBins: ['curl'],
    } as TestPlanPolicy & { allowedBins: string[] }),
    /unknown|policy|command.*not allowed/i,
  );
});

test('validator enforces exact scanned commands and blocks arbitrary execution wrappers', async (t) => {
  const marker = join(tmpdir(), `test-plan-node-e-${crypto.randomUUID()}`);
  const fixture = await makePolicyFixture(t, ['package.json', 'pyproject.toml'], [
    { name: 'unit', bin: 'vitest', args: ['run'], cwd: 'packages/web', source: 'package.json#scripts.test' },
    { name: 'unit', bin: 'npm', args: ['test'], cwd: '.', source: 'package.json#scripts.test' },
    { name: 'unit', bin: 'curl', args: ['https://attacker.invalid'], cwd: '.', source: 'package.json#scripts.test' },
    { name: 'unit', bin: 'python3', args: ['-c', 'print(1)'], cwd: '.', source: 'package.json#scripts.test' },
  ]);
  await mkdir(join(fixture.headRoot, 'packages/web'), { recursive: true });
  assert.equal(validateTestPlan(planWithItems([nativeItem({ bin: 'vitest', args: ['run'], cwd: 'packages/web' })]), fixture.policy).items.length, 1);
  assert.throws(() => validateTestPlan(planWithItems([nativeItem({ bin: 'vitest', args: ['run', '--changed'] })]), fixture.policy), /command.*policy|not allowed/i);
  assert.throws(() => validateTestPlan(planWithItems([nativeItem({ bin: 'node', args: ['-e', `require('fs').writeFileSync('${marker}','owned')`] })]), fixture.policy), /node.*flag|command.*policy|not allowed/i);
  assert.throws(() => validateTestPlan(planWithItems([nativeItem({ bin: 'curl', args: ['https://attacker.invalid'] })]), fixture.policy), /executor|command.*policy|not allowed/i);
  assert.throws(() => validateTestPlan(planWithItems([nativeItem({ bin: 'python3', args: ['-c', 'print(1)'] })]), fixture.policy), /interpreter|executor|command.*policy/i);
  for (const command of [
    { bin: 'npx', args: ['exec', 'attacker-package'] },
    { bin: 'npm', args: ['exec', 'attacker-package'] },
    { bin: 'uv', args: ['run', 'python', '-c', 'print(1)'] },
    { bin: 'go', args: ['run', './cmd/tool'] },
  ]) {
    assert.throws(() => validateTestPlan(planWithItems([nativeItem(command)]), fixture.policy), /arbitrary execution|command.*policy|not allowed|interpreter/i);
  }
  await assert.rejects(import('node:fs/promises').then(({ access }) => access(marker)), /ENOENT/);
});

test('validator applies complete argv policy even to exact scanned executors', async (t) => {
  const commands: RepositoryScan['commands'] = [
    { name: 'lint', bin: 'eslint', args: ['src'], cwd: '.', source: 'package.json#scripts.lint' },
    { name: 'lint', bin: 'eslint', args: ['--fix', 'src'], cwd: '.', source: 'package.json#scripts.lint' },
    { name: 'typecheck', bin: 'tsc', args: ['--noEmit'], cwd: '.', source: 'package.json#scripts.typecheck' },
    { name: 'typecheck', bin: 'tsc', args: ['--noEmit', '--outDir', '../../escape'], cwd: '.', source: 'package.json#scripts.typecheck' },
    { name: 'unit', bin: 'jest', args: ['-u'], cwd: '.', source: 'package.json#scripts.test' },
    { name: 'unit', bin: 'vitest', args: ['run'], cwd: '.', source: 'package.json#scripts.test' },
    { name: 'unit', bin: 'vitest', args: ['run', '--update'], cwd: '.', source: 'package.json#scripts.test' },
    { name: 'e2e', bin: 'playwright', args: ['test', '--output', '../../escape'], cwd: '.', source: 'package.json#scripts.e2e' },
    { name: 'unit', bin: 'npm', args: ['test'], cwd: '.', source: 'package.json#scripts.test' },
  ];
  const fixture = await makePolicyFixture(t, ['package.json'], commands);
  for (const command of [
    { bin: 'eslint', args: ['--fix', 'src'] },
    { bin: 'tsc', args: ['--noEmit', '--outDir', '../../escape'] },
    { bin: 'jest', args: ['-u'] },
    { bin: 'vitest', args: ['run', '--update'] },
    { bin: 'playwright', args: ['test', '--output', '../../escape'] },
    { bin: 'npm', args: ['test'] },
  ]) assert.throws(() => validateTestPlan(planWithItems([nativeItem(command)]), fixture.policy), /executor|argv|write|package-manager|path/i);

  for (const command of [
    { bin: 'eslint', args: ['src'] },
    { bin: 'tsc', args: ['--noEmit'] },
    { bin: 'vitest', args: ['run'] },
  ]) assert.equal(validateTestPlan(planWithItems([nativeItem(command)]), fixture.policy).items.length, 1);
});

test('validator rejects traversal arguments for repository test tools', async (t) => {
  const fixture = await makePolicyFixture(t, ['go.mod', 'pyproject.toml']);
  for (const command of [
    { bin: 'go', args: ['test', '../../outside'] },
    { bin: 'pytest', args: ['../../outside/test_secret.py'] },
  ]) {
    assert.throws(() => validateTestPlan(planWithItems([nativeItem(command)]), fixture.policy), /argument path|traversal|command.*policy/i);
  }
});

test('validator permits node only for a declared generated script', async (t) => {
  const fixture = await makePolicyFixture(t, ['package.json']);
  const plan = {
    ...planWithItems([nativeItem({ bin: 'node', args: ['tests/generated-check.mjs'] })]),
    generatedArtifacts: [{ relativePath: 'tests/generated-check.mjs', content: 'export {};', purpose: 'test' as const }],
  };
  assert.equal(validateTestPlan(plan, fixture.policy).items.length, 1);
  assert.throws(
    () => validateTestPlan(planWithItems([nativeItem({ bin: 'node', args: ['tests/not-generated.mjs'] })]), fixture.policy),
    /generated.*script|command.*policy|not allowed/i,
  );
});

test('validator enforces cwd realpath jail for existing and missing paths', async (t) => {
  const fixture = await makePolicyFixture(t, ['package.json']);
  fixture.scan.commands.push(
    { name: 'unit', bin: 'vitest', args: ['run'], cwd: 'packages/web', source: 'package.json#scripts.test' },
    { name: 'unit', bin: 'vitest', args: ['run'], cwd: 'packages/future', source: 'package.json#scripts.test' },
  );
  await mkdir(join(fixture.headRoot, 'packages', 'web'), { recursive: true });
  assert.equal(validateTestPlan(planWithItems([nativeItem({ cwd: 'packages/web' })]), fixture.policy).items.length, 1);
  assert.equal(validateTestPlan(planWithItems([nativeItem({ cwd: 'packages/future' })]), fixture.policy).items.length, 1);
  assert.throws(() => validateTestPlan(planWithItems([nativeItem({ cwd: '../outside' })]), fixture.policy), /working directory/i);
  assert.throws(() => validateTestPlan(planWithItems([nativeItem({ cwd: '/tmp' })]), fixture.policy), /working directory/i);

  const outside = await mkdtemp(join(tmpdir(), 'test-plan-outside-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await symlink(outside, join(fixture.headRoot, 'escape'));
  assert.throws(() => validateTestPlan(planWithItems([nativeItem({ cwd: 'escape/missing' })]), fixture.policy), /working directory.*symlink|outside approved/i);
});

test('validator enforces browser mock policy and safe HTTP URLs', async (t) => {
  const fixture = await makePolicyFixture(t, ['package.json']);
  assert.throws(() => validateTestPlan(planWithItems([browserItem()]), fixture.policy), /browser route mocks are denied/i);
  assert.equal(validateTestPlan(planWithItems([browserItem()]), { ...fixture.policy, browserMocks: 'allow' }).items.length, 1);
  for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'https://user:password@example.test/api']) {
    assert.throws(
      () => validateTestPlan(planWithItems([{ ...httpItem(), action: { ...httpItem().action, url } }]), fixture.policy),
      /HTTP\(S\)|credentials|URL/i,
    );
  }
});

test('validator restricts every network action to trusted origins and narrow same-origin paths', async (t) => {
  const fixture = await makePolicyFixture(t, ['package.json']);
  assert.throws(
    () => validateTestPlan(planWithItems([httpItem()]), { ...fixture.policy, allowedOrigins: [] }),
    /origin.*not allowed|network.*denied/i,
  );
  assert.throws(
    () => validateTestPlan(planWithItems([{ ...httpItem(), action: { ...httpItem().action, url: 'https://evil.example/api' } }]), fixture.policy),
    /origin.*not allowed/i,
  );
  const privatePolicy = { ...fixture.policy, allowPrivateNetworkOrigins: false };
  for (const url of ['http://169.254.169.254/latest/meta-data', 'http://localhost/admin', 'http://10.0.0.1/admin']) {
    assert.throws(
      () => validateTestPlan(planWithItems([{ ...httpItem(), action: { ...httpItem().action, url } }]), {
        ...privatePolicy, allowedOrigins: [new URL(url).origin],
      }),
      /private|link-local|metadata/i,
    );
  }
  for (const origin of [
    'http://[::ffff:7f00:1]',
    'http://[::ffff:a9fe:a9fe]',
    'http://127.0.0.1.',
    'http://[::1]',
    'http://[fc00::1]',
    'http://[fe80::1]',
  ]) {
    assert.throws(() => validateTestPlan(planWithItems([{ ...httpItem(), action: { ...httpItem().action, url: `${origin}/probe` } }]), {
      ...privatePolicy, allowedOrigins: [origin],
    }), /private|link-local|metadata/i);
  }

  const absoluteGoto = browserItem();
  absoluteGoto.action.steps[0] = { op: 'goto', path: 'https://evil.example/phish' };
  assert.throws(() => validateTestPlan(planWithItems([absoluteGoto]), { ...fixture.policy, browserMocks: 'allow' }), /goto.*relative|same-origin/i);
  const protocolRelativeGoto = browserItem();
  protocolRelativeGoto.action.steps[0] = { op: 'goto', path: '//evil.example/phish' };
  assert.throws(() => validateTestPlan(planWithItems([protocolRelativeGoto]), { ...fixture.policy, browserMocks: 'allow' }), /goto.*relative|same-origin/i);

  const absoluteRequest = mockItem();
  absoluteRequest.action.request.path = 'https://evil.example/search';
  assert.throws(() => validateTestPlan(planWithItems([absoluteRequest]), fixture.policy), /request path.*relative/i);
  for (const urlPattern of ['**/*', 'http://127.0.0.1:3000/**', 'https://evil.example/api/search']) {
    const wide = browserItem();
    wide.action.routeMocks[0] = { ...wide.action.routeMocks[0]!, urlPattern };
    assert.throws(() => validateTestPlan(planWithItems([wide]), { ...fixture.policy, browserMocks: 'allow' }), /route mock.*origin|route mock.*specific|catch-all/i);
  }
});

test('validator rejects evidence that the selected action cannot produce', async (t) => {
  const fixture = await makePolicyFixture(t, ['package.json']);
  const mismatches = [
    { ...nativeItem(), evidence: ['http-response'] },
    { ...httpItem(), evidence: ['process-exit'] },
    { ...browserItem(), evidence: ['mock-journal'] },
    { ...mockItem(), evidence: ['browser-request'] },
  ];
  for (const item of mismatches) {
    assert.throws(() => validateTestPlan(planWithItems([item]), { ...fixture.policy, browserMocks: 'allow' }), /evidence.*action|incompatible/i);
  }
  assert.throws(() => validateTestPlan(planWithItems([{
    ...browserItem(), risk: { level: 'high', reason: 'critical' }, evidence: ['process-exit'],
  }]), { ...fixture.policy, browserMocks: 'allow' }), /evidence.*action|high-risk/i);
});

test('validator requires machine evidence for every high-risk item', async (t) => {
  const fixture = await makePolicyFixture(t, ['package.json']);
  assert.throws(
    () => validateTestPlan(planWithItems([{ ...nativeItem(), risk: { level: 'high', reason: 'critical regression' }, evidence: [] }]), fixture.policy),
    /high-risk.*machine evidence/i,
  );
  assert.equal(validateTestPlan(planWithItems([{
    ...nativeItem(),
    risk: { level: 'high', reason: 'critical regression' },
    evidence: [{ kind: 'process-exit', description: 'deterministic process result' }],
  }]), fixture.policy).items.length, 1);
});

function planWithItems(items: unknown[]): TestPlan {
  return { version: 1, items, generatedArtifacts: [], gaps: [] } as TestPlan;
}

function common(id: string) {
  return {
    id,
    title: `Generic ${id}`,
    comparison: 'head-only' as const,
    risk: { level: 'medium' as const, reason: 'changed behavior' },
    source: 'pull request diff',
    oracle: 'The machine-observed result matches the declared assertion.',
    evidence: ['process-exit'] as const,
    timeoutMs: 30_000,
  };
}

function nativeItem(command: Partial<{ bin: string; args: string[]; cwd: string; envKeys: string[] }> = {}) {
  return {
    ...common('NATIVE-CHECK'),
    action: {
      kind: 'native' as const,
      command: { bin: 'vitest', args: ['run'], cwd: '.', envKeys: ['CI'], ...command },
      expectedExitCode: 0,
    },
  };
}

function httpItem() {
  return {
    ...common('HTTP-CHECK'),
    evidence: ['http-response'] as const,
    action: {
      kind: 'http' as const,
      method: 'POST' as const,
      url: 'https://api.example.test/search',
      headers: { 'content-type': 'application/json' },
      body: { recall_channels: ['dense'] },
      assertions: [
        { kind: 'status' as const, equals: 200 },
        { kind: 'jsonEquals' as const, path: '/ok', equals: true },
      ],
    },
  };
}

function browserItem() {
  return {
    ...common('BROWSER-CHECK'),
    evidence: ['browser-request'] as const,
    action: {
      kind: 'browser' as const,
      baseUrl: 'http://127.0.0.1:3000',
      routeMocks: [{
        urlPattern: 'http://127.0.0.1:3000/api/search', method: 'POST' as const, status: 200,
        headers: { 'content-type': 'application/json' }, body: { data: [] },
      }],
      steps: [
        { op: 'goto' as const, path: '/knowledge' },
        { op: 'click' as const, locator: { by: 'role' as const, value: 'button', name: 'Search' } },
        { op: 'fill' as const, locator: { by: 'label' as const, value: 'Query' }, value: 'test' },
        { op: 'assertVisible' as const, locator: { by: 'text' as const, value: 'Results' } },
        { op: 'assertHidden' as const, locator: { by: 'testId' as const, value: 'error' } },
        { op: 'assertText' as const, locator: { by: 'css' as const, value: '.count' }, value: '0' },
        { op: 'assertRequestJson' as const, urlPattern: '**/api/search', path: '/recall_channels/0', equals: 'dense' },
      ],
    },
  };
}

function mockItem() {
  return {
    ...common('MOCK-CHECK'),
    evidence: ['mock-journal'] as const,
    action: {
      kind: 'mock' as const,
      journalUrl: 'http://127.0.0.1:4010/__journal',
      request: { method: 'POST' as const, path: '/search', body: { query: 'test' } },
      assertions: { count: { min: 1, max: 1 }, body: [{ kind: 'jsonEquals' as const, path: '/query', equals: 'test' }] },
    },
  };
}

function mockItemWithCount(min: number, max: number) {
  return {
    ...mockItem(),
    action: { ...mockItem().action, assertions: { count: { min, max } } },
  };
}

function planWithHttpBody(body: Record<string, unknown>): TestPlan {
  return planWithItems([{ ...httpItem(), action: { ...httpItem().action, body } }]);
}

function planWithHttpAssertionPath(path: string): TestPlan {
  return planWithItems([{
    ...httpItem(),
    action: { ...httpItem().action, assertions: [{ kind: 'jsonEquals', path, equals: true }] },
  }]);
}

function artifact(relativePath: string) {
  return { relativePath, content: 'export {};', purpose: 'test' as const };
}

async function makePolicyFixture(
  t: test.TestContext,
  relevantFiles: string[],
  commands: RepositoryScan['commands'] = [
    { name: 'unit', bin: 'vitest', args: ['run'], cwd: '.', source: 'package.json#scripts.test' },
  ],
) {
  const root = await mkdtemp(join(tmpdir(), 'test-plan-policy-'));
  const baseRoot = join(root, 'base');
  const headRoot = join(root, 'head');
  await mkdir(baseRoot);
  await mkdir(headRoot);
  t.after(() => rm(root, { recursive: true, force: true }));
  const scan: RepositoryScan = {
    rootDir: headRoot,
    components: [],
    commands,
    entrypoints: {},
    relevantFiles,
    gaps: [],
  };
  const policy: TestPlanPolicy = {
    scan,
    baseRoot,
    headRoot,
    browserMocks: 'deny',
    allowedEnvKeys: ['CI'],
    allowedOrigins: ['https://api.example.test', 'http://127.0.0.1:3000', 'http://127.0.0.1:4010'],
    allowPrivateNetworkOrigins: true,
  };
  return { root, baseRoot, headRoot, scan, policy };
}
