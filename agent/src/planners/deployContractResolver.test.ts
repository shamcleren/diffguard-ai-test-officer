import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { resolveDeployContract } from './deployContractResolver.js';
import type { RepositoryScan } from '../scanners/repositoryScanner.js';

async function makeFixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'contract-resolver-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return {
    root,
    async write(path: string, contents: string) {
      const target = join(root, path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, contents);
      return target;
    },
  };
}

function scan(rootDir: string): RepositoryScan {
  return {
    rootDir,
    packageManager: 'npm',
    components: [{ id: '@bk-aidev/website', root: 'src/frontend/website', role: 'web', runtime: 'node >= 22', framework: 'vue' }],
    commands: [{ name: 'build', bin: 'npm', args: ['run', 'build'], cwd: 'src/frontend/website', source: 'src/frontend/website/package.json#scripts.build' }],
    entrypoints: {},
    relevantFiles: ['src/frontend/website/package.json'],
    gaps: [{ code: 'web-entrypoint-unknown', detail: 'Web base URL could not be detected.' }],
  };
}

test('automatic contract contains detection and unknown verification gaps without demo defaults', async (t) => {
  const fixture = await makeFixture(t);

  const contract = await resolveDeployContract('auto', scan(fixture.root));

  assert.notEqual(contract.app.name, 'demo-shop');
  assert.equal(contract.app.repoRoot, fixture.root);
  assert.equal(contract.healthCheck, undefined);
  assert.deepEqual(contract.entrypoints, {});
  assert.equal(contract.project?.detection?.packageManager, 'npm');
  assert.deepEqual(contract.project?.detection?.commands, [{ name: 'build', bin: 'npm', args: ['run', 'build'], cwd: 'src/frontend/website', source: 'src/frontend/website/package.json#scripts.build' }]);
  assert.ok(contract.verificationGaps?.some((gap) => gap.code === 'web-entrypoint-unknown'));
  assert.ok(contract.verificationGaps?.some((gap) => gap.code === 'health-check-unknown'));
  assert.ok(!JSON.stringify(contract).includes('localhost'));
});

test('explicit YAML overlays only supplied fields on automatic detection', async (t) => {
  const fixture = await makeFixture(t);
  await fixture.write('config/ai-test.yaml', [
    'app:',
    '  name: bk-aidev',
    'deploy:',
    '  type: existing-service',
    'healthCheck:',
    '  url: https://preview.example.test/healthz',
    '  timeoutSeconds: 12',
    'entrypoints:',
    '  web:',
    '    baseUrl: https://preview.example.test',
  ].join('\n'));

  const contract = await resolveDeployContract('config/ai-test.yaml', scan(fixture.root));

  assert.equal(contract.app.name, 'bk-aidev');
  assert.equal(contract.app.repoRoot, fixture.root);
  assert.deepEqual(contract.deploy, { type: 'existing-service' });
  assert.deepEqual(contract.healthCheck, { url: 'https://preview.example.test/healthz', timeoutSeconds: 12 });
  assert.deepEqual(contract.entrypoints.web, { baseUrl: 'https://preview.example.test' });
  assert.equal(contract.entrypoints.api, undefined);
  assert.ok(!contract.verificationGaps?.some((gap) => gap.code === 'web-entrypoint-unknown'));
  assert.ok(!contract.verificationGaps?.some((gap) => gap.code === 'health-check-unknown'));
  assert.equal(contract.project?.detection?.packageManager, 'npm');
});

test('keeps unknown URLs undefined when explicit YAML does not provide them', async (t) => {
  const fixture = await makeFixture(t);
  await fixture.write('ai-test.yaml', 'app:\n  name: bk-aidev\n');

  const contract = await resolveDeployContract('ai-test.yaml', scan(fixture.root));

  assert.equal(contract.healthCheck, undefined);
  assert.equal(contract.entrypoints.web, undefined);
  assert.ok(contract.verificationGaps?.some((gap) => gap.code === 'web-entrypoint-unknown'));
});

test('rejects traversal and symlink contract paths', async (t) => {
  const fixture = await makeFixture(t);
  const outside = await mkdtemp(join(tmpdir(), 'contract-outside-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(join(outside, 'ai-test.yaml'), 'app:\n  name: escaped\n');
  await symlink(join(outside, 'ai-test.yaml'), join(fixture.root, 'linked.yaml'));

  await assert.rejects(resolveDeployContract('../ai-test.yaml', scan(fixture.root)), /traversal/);
  await assert.rejects(resolveDeployContract('linked.yaml', scan(fixture.root)), /symbolic link/);
});

test('rejects unsafe YAML object keys, aliases, and unexpected types', async (t) => {
  const fixture = await makeFixture(t);
  await fixture.write('prototype.yaml', 'app:\n  name: safe\n__proto__:\n  polluted: true\n');
  await fixture.write('aliases.yaml', `seed: &seed [1, 2, 3]\napp:\n  name: aliases\ntest: [${Array.from({ length: 40 }, () => '*seed').join(', ')}]\n`);
  await fixture.write('wrong.yaml', 'app: []\n');

  await assert.rejects(resolveDeployContract('prototype.yaml', scan(fixture.root)), /unsafe key/);
  await assert.rejects(resolveDeployContract('aliases.yaml', scan(fixture.root)), /alias|YAML/i);
  await assert.rejects(resolveDeployContract('wrong.yaml', scan(fixture.root)), /app: invalid_type/);
  assert.equal(({} as { polluted?: boolean }).polluted, undefined);
});

test('reports malformed YAML without leaking source contents', async (t) => {
  const fixture = await makeFixture(t);
  await fixture.write('broken.yaml', 'app: [TOP_SECRET_CONTENT');

  await assert.rejects(
    resolveDeployContract('broken.yaml', scan(fixture.root)),
    (error: unknown) => error instanceof Error && /Unable to parse deploy contract YAML/.test(error.message) && !error.message.includes('TOP_SECRET_CONTENT'),
  );
});

test('rejects unknown and invalid nested contract fields after overlay', async (t) => {
  const fixture = await makeFixture(t);
  const probes: Array<[string, string, RegExp]> = [
    ['unknown.yaml', 'app:\n  name: safe\nunknownField: true\n', /unknownField|unknown field/],
    ['deploy.yaml', 'deploy:\n  type: 7\n', /deploy\.type/],
    ['health.yaml', 'healthCheck:\n  url: ""\n', /healthCheck/],
    ['entrypoint.yaml', 'entrypoints:\n  web:\n    baseUrl: ""\n', /entrypoints\.web\.baseUrl/],
    ['detection.yaml', 'project:\n  detection:\n    commands: []\n', /project\.detection\.commands|unknown field/],
  ];
  for (const [name, yaml, expected] of probes) {
    await fixture.write(name, yaml);
    await assert.rejects(resolveDeployContract(name, scan(fixture.root)), expected);
  }
});

test('legacy explicit contract still requires an API or web entrypoint while health is optional', async (t) => {
  const fixture = await makeFixture(t);
  const withoutEntrypoint = await fixture.write('without-entrypoint.yaml', [
    'app:',
    '  name: legacy',
    '  repoRoot: .',
    'deploy:',
    '  type: existing-service',
    'entrypoints: {}',
  ].join('\n'));
  const withEntrypoint = await fixture.write('with-entrypoint.yaml', [
    'app:',
    '  name: legacy',
    '  repoRoot: .',
    'deploy:',
    '  type: existing-service',
    'entrypoints:',
    '  api:',
    '    baseUrl: https://api.example.test',
  ].join('\n'));

  await assert.rejects(resolveDeployContract(withoutEntrypoint), /entrypoints\.api or entrypoints\.web/);
  const contract = await resolveDeployContract(withEntrypoint);
  assert.equal(contract.healthCheck, undefined);
  assert.equal(contract.entrypoints.api?.baseUrl, 'https://api.example.test');
});
