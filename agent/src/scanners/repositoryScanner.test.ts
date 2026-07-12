import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { REPOSITORY_SCAN_LIMITS, scanRepository } from './repositoryScanner.js';

async function makeFixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'repository-scan-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return {
    root,
    async write(path: string, contents: string | Uint8Array) {
      const target = join(root, path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, contents);
    },
  };
}

test('discovers the bk-aidev frontend package and safe native commands', async (t) => {
  const fixture = await makeFixture(t);
  await fixture.write('package-lock.json', '{}');
  await fixture.write('src/frontend/website/package.json', JSON.stringify({
    name: '@bk-aidev/website',
    scripts: {
      lint: 'eslint --ext .ts,.vue lib/client/src',
      build: 'npm run build:client',
      dev: 'node scripts/dev.js',
    },
    engines: { node: '>= 22' },
    dependencies: { vue: '^3.5.5', '@blueking/cli-service': '0.2.1' },
  }));
  await fixture.write('src/frontend/website/lib/client/src/components/knowledge/search-setting/index.vue', '<template />');

  const scan = await scanRepository({
    rootDir: fixture.root,
    changedPaths: ['src/frontend/website/lib/client/src/components/knowledge/search-setting/index.vue'],
  });

  assert.equal(scan.rootDir, await realpath(fixture.root));
  assert.equal(scan.packageManager, 'npm');
  assert.deepEqual(scan.components, [{
    id: '@bk-aidev/website',
    root: 'src/frontend/website',
    role: 'web',
    runtime: 'node >= 22',
    framework: 'vue',
  }]);
  assert.deepEqual(scan.commands.map(({ name, bin, args, cwd }) => ({ name, bin, args, cwd })), [
    { name: 'build', bin: 'npm', args: ['run', 'build:client'], cwd: 'src/frontend/website' },
    { name: 'lint', bin: 'eslint', args: ['--ext', '.ts,.vue', 'lib/client/src'], cwd: 'src/frontend/website' },
  ]);
  assert.deepEqual(scan.relevantFiles, [
    'package-lock.json',
    'src/frontend/website/lib/client/src/components/knowledge/search-setting/index.vue',
    'src/frontend/website/package.json',
  ]);
});

test('does not invent a web entrypoint when no reliable signal exists', async (t) => {
  const fixture = await makeFixture(t);
  await fixture.write('package.json', JSON.stringify({ dependencies: { vue: '^3' } }));
  await fixture.write('src/ui.ts', 'export const ui = true;');

  const scan = await scanRepository({ rootDir: fixture.root, changedPaths: ['src/ui.ts'] });

  assert.equal(scan.entrypoints.web, undefined);
  assert.ok(scan.gaps.some((gap) => gap.code === 'web-entrypoint-unknown'));
});

test('uses package-manager argv for compound scripts and never executes them', async (t) => {
  const fixture = await makeFixture(t);
  const marker = join(fixture.root, 'must-not-exist');
  await fixture.write('package.json', JSON.stringify({
    scripts: {
      lint: `eslint src && touch ${marker}`,
      test: 'vitest run',
      'test:integration': 'node integration.mjs | tee output.log',
      build: 'NODE_ENV=production vite build > output.log',
      typecheck: 'sh -c "tsc --noEmit $(echo x)"',
      e2e: 'playwright test --grep "checkout flow"',
    },
  }));

  const scan = await scanRepository({ rootDir: fixture.root, changedPaths: ['package.json'] });

  assert.deepEqual(scan.commands.map(({ name, bin, args }) => ({ name, bin, args })), [
    { name: 'build', bin: 'npm', args: ['run', 'build'] },
    { name: 'e2e', bin: 'playwright', args: ['test', '--grep', 'checkout flow'] },
    { name: 'integration', bin: 'npm', args: ['run', 'test:integration'] },
    { name: 'lint', bin: 'npm', args: ['run', 'lint'] },
    { name: 'typecheck', bin: 'npm', args: ['run', 'typecheck'] },
    { name: 'unit', bin: 'vitest', args: ['run'] },
  ]);
  await assert.rejects(readFile(marker), /ENOENT/);
});

test('detects bounded language manifests and reports malformed files without contents', async (t) => {
  const fixture = await makeFixture(t);
  await fixture.write('pyproject.toml', '[project\nsecret = "do-not-leak"');
  await fixture.write('services/go/go.mod', 'module example.test/service\n\ngo 1.23\n');
  await fixture.write('services/java/pom.xml', '<project><artifactId>broken');
  await fixture.write('services/gradle/build.gradle', 'plugins { id "java" }');
  await fixture.write('requirements.txt', 'pytest==8.0.0\n');

  const scan = await scanRepository({
    rootDir: fixture.root,
    changedPaths: ['services/go/main.go', 'services/java/src/App.java', 'services/gradle/src/App.java'],
  });

  assert.ok(scan.components.some((component) => component.root === 'services/go' && component.runtime === 'go 1.23'));
  assert.ok(scan.components.some((component) => component.root === 'services/gradle' && component.runtime === 'jvm'));
  assert.ok(scan.gaps.some((gap) => gap.code === 'manifest-parse-failed'));
  assert.ok(scan.gaps.every((gap) => !gap.detail.includes('do-not-leak')));
});

test('rejects absolute, traversal, and symlink-escape changed paths', async (t) => {
  const fixture = await makeFixture(t);
  const outside = await mkdtemp(join(tmpdir(), 'repository-scan-outside-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(join(outside, 'package.json'), '{}');
  await symlink(outside, join(fixture.root, 'escape'));

  await assert.rejects(scanRepository({ rootDir: fixture.root, changedPaths: ['/etc/passwd'] }), /relative path/);
  await assert.rejects(scanRepository({ rootDir: fixture.root, changedPaths: ['../outside'] }), /traversal/);
  await assert.rejects(scanRepository({ rootDir: fixture.root, changedPaths: ['escape/package.json'] }), /outside repository|symbolic link/);
});

test('sorts and bounds relevant files deterministically', async (t) => {
  const fixture = await makeFixture(t);
  const paths: string[] = [];
  for (let index = 44; index >= 0; index -= 1) {
    const path = `src/file-${String(index).padStart(2, '0')}.ts`;
    paths.push(path);
    await fixture.write(path, `export const value${index} = ${index};`);
  }
  await fixture.write('src/oversized.ts', new Uint8Array(256 * 1024 + 1));

  const first = await scanRepository({ rootDir: fixture.root, changedPaths: [...paths, 'src/oversized.ts'] });
  const second = await scanRepository({ rootDir: fixture.root, changedPaths: [...paths].reverse() });

  assert.equal(first.relevantFiles.length, 40);
  assert.deepEqual(first.relevantFiles, [...first.relevantFiles].sort());
  assert.ok(!first.relevantFiles.includes('src/oversized.ts'));
  assert.deepEqual(first.relevantFiles, second.relevantFiles);
  assert.ok(first.gaps.some((gap) => gap.code === 'relevant-files-truncated'));
});

test('bounds changed paths and candidate probes with deterministic gaps', async (t) => {
  const fixture = await makeFixture(t);
  const changedPaths = Array.from(
    { length: REPOSITORY_SCAN_LIMITS.changedPaths + 7 },
    (_, index) => `component-${String(index).padStart(4, '0')}/src/file.ts`,
  );

  const first = await scanRepository({ rootDir: fixture.root, changedPaths });
  const second = await scanRepository({ rootDir: fixture.root, changedPaths: [...changedPaths].reverse() });

  assert.deepEqual(first, second);
  assert.ok(first.gaps.some((gap) => gap.code === 'changed-paths-truncated'));
  assert.ok(first.gaps.some((gap) => gap.code === 'manifest-candidates-truncated'));
});

test('bounds aggregate manifest bytes before reading and keeps sorting deterministic', async (t) => {
  const fixture = await makeFixture(t);
  const paddingSize = Math.min(
    REPOSITORY_SCAN_LIMITS.manifestBytes - 1_024,
    Math.floor(REPOSITORY_SCAN_LIMITS.aggregateManifestBytes / 3) + 1_024,
  );
  const manifest = `${JSON.stringify({ name: 'bounded', scripts: { build: 'vite build' } })}${' '.repeat(paddingSize)}`;
  await fixture.write('package.json', manifest);
  await fixture.write('a/package.json', manifest);
  await fixture.write('b/package.json', manifest);

  const first = await scanRepository({ rootDir: fixture.root, changedPaths: ['b/src/file.ts', 'a/src/file.ts'] });
  const second = await scanRepository({ rootDir: fixture.root, changedPaths: ['a/src/file.ts', 'b/src/file.ts'] });

  assert.deepEqual(first, second);
  assert.ok(first.gaps.some((gap) => gap.code === 'manifest-bytes-truncated'));
  assert.ok(first.relevantFiles.length < 3);
});

test('manifest candidate symlinks cannot bypass bounded reads', async (t) => {
  const fixture = await makeFixture(t);
  const outside = await mkdtemp(join(tmpdir(), 'repository-scan-manifest-outside-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(join(outside, 'package.json'), JSON.stringify({ scripts: { build: 'touch escaped' } }));
  await symlink(join(outside, 'package.json'), join(fixture.root, 'package.json'));

  await assert.rejects(
    scanRepository({ rootDir: fixture.root, changedPaths: ['src/file.ts'] }),
    /symbolic link/,
  );
});

test('rejects raw changed path arrays before unique sorting or path disclosure', async (t) => {
  const fixture = await makeFixture(t);
  const rawPaths = Array.from(
    { length: REPOSITORY_SCAN_LIMITS.rawChangedPaths + 1 },
    (_, index) => `secret-${index}/file.ts`,
  );

  await assert.rejects(
    scanRepository({ rootDir: fixture.root, changedPaths: rawPaths }),
    (error: unknown) => error instanceof Error
      && error.message === 'Repository scan raw changed path limit exceeded.'
      && !error.message.includes('secret-'),
  );
});

test('bounds deep ancestor and manifest candidate expansion deterministically', async (t) => {
  const fixture = await makeFixture(t);
  await fixture.write('package.json', JSON.stringify({ name: 'root-package', scripts: { build: 'vite build' } }));
  const deepPaths = Array.from({ length: REPOSITORY_SCAN_LIMITS.changedPaths }, (_, index) => {
    const segments = [
      `component-${String(index).padStart(3, '0')}`,
      ...Array.from({ length: REPOSITORY_SCAN_LIMITS.pathSegments - 2 }, (__, depth) => `level-${String(depth).padStart(2, '0')}`),
      'file.ts',
    ];
    return segments.join('/');
  });

  const first = await scanRepository({ rootDir: fixture.root, changedPaths: deepPaths });
  const second = await scanRepository({ rootDir: fixture.root, changedPaths: [...deepPaths].reverse() });

  assert.deepEqual(first, second);
  assert.ok(first.gaps.some((gap) => gap.code === 'candidate-directories-truncated'));
  assert.ok(first.gaps.some((gap) => gap.code === 'manifest-candidates-truncated'));
  assert.ok(first.relevantFiles.includes('package.json'));
  assert.ok(first.components.some((component) => component.id === 'root-package'));
});

test('parses standard TOML fields without treating comments or unrelated tables as dependencies', async (t) => {
  const fixture = await makeFixture(t);
  await fixture.write('services/project/pyproject.toml', [
    '# Django is documentation here, not a dependency',
    '[project]',
    'name = "real-service"',
    'dependencies = ["FastAPI>=0.115"]',
    '[tool.fake]',
    'name = "fake-service"',
    'dependencies = ["Django>=5"]',
  ].join('\n'));
  await fixture.write('services/poetry/pyproject.toml', [
    '[tool.poetry]',
    'name = "poetry-service"',
    '[tool.poetry.dependencies]',
    'python = "^3.11"',
    'Django = "^5.1"',
  ].join('\n'));

  const scan = await scanRepository({
    rootDir: fixture.root,
    changedPaths: ['services/project/app.py', 'services/poetry/app.py'],
  });

  assert.ok(scan.components.some((item) => item.id === 'real-service' && item.framework === 'fastapi' && item.role === 'api'));
  assert.ok(scan.components.some((item) => item.id === 'poetry-service' && item.framework === 'django' && item.role === 'api'));
  assert.ok(!scan.components.some((item) => item.id === 'fake-service'));
});

test('parses Maven project artifact and standard dependencies without selecting parent coordinates', async (t) => {
  const fixture = await makeFixture(t);
  await fixture.write('services/java/pom.xml', [
    '<?xml version="1.0"?>',
    '<project>',
    '  <parent><groupId>org.example</groupId><artifactId>parent-bom</artifactId><version>1</version></parent>',
    '  <artifactId>child-service</artifactId>',
    '  <dependencies>',
    '    <dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-web</artifactId></dependency>',
    '  </dependencies>',
    '</project>',
  ].join('\n'));

  const scan = await scanRepository({ rootDir: fixture.root, changedPaths: ['services/java/src/App.java'] });

  assert.ok(scan.components.some((item) => item.id === 'child-service' && item.framework === 'spring-boot' && item.role === 'api'));
  assert.ok(!scan.components.some((item) => item.id === 'parent-bom'));
});

test('preserves empty quoted argv and falls back when escaping or quotes are ambiguous', async (t) => {
  const fixture = await makeFixture(t);
  await fixture.write('package.json', JSON.stringify({
    scripts: {
      test: 'vitest --grep ""',
      'test:integration': "vitest --grep ''",
      e2e: 'playwright test escaped\\ space',
      build: 'vite build --mode "unterminated',
    },
  }));

  const scan = await scanRepository({ rootDir: fixture.root, changedPaths: ['package.json'] });

  assert.deepEqual(scan.commands.map(({ name, bin, args }) => ({ name, bin, args })), [
    { name: 'build', bin: 'npm', args: ['run', 'build'] },
    { name: 'e2e', bin: 'npm', args: ['run', 'e2e'] },
    { name: 'integration', bin: 'vitest', args: ['--grep', ''] },
    { name: 'unit', bin: 'vitest', args: ['--grep', ''] },
  ]);
});

test('uses locale-independent UTF-16 code-unit ordering', async (t) => {
  const fixture = await makeFixture(t);
  for (const root of ['z', 'ä', 'A']) {
    await fixture.write(`${root}/package.json`, JSON.stringify({ name: root }));
  }

  const scan = await scanRepository({
    rootDir: fixture.root,
    changedPaths: ['z/file.ts', 'ä/file.ts', 'A/file.ts'],
  });

  assert.deepEqual(scan.components.map((component) => component.root), ['A', 'z', 'ä']);
});

test('falls back for unquoted shell comments and expansions while preserving quoted literals', async (t) => {
  const fixture = await makeFixture(t);
  await fixture.write('package.json', JSON.stringify({
    scripts: {
      lint: 'eslint src # generated files',
      typecheck: 'tsc ~/workspace/tsconfig.json',
      build: 'vite build [ab]',
      e2e: 'playwright test {chromium,firefox}',
      test: 'vitest --grep "#tag [a] {b} ~"',
    },
  }));

  const scan = await scanRepository({ rootDir: fixture.root, changedPaths: ['package.json'] });

  assert.deepEqual(scan.commands.map(({ name, bin, args }) => ({ name, bin, args })), [
    { name: 'build', bin: 'npm', args: ['run', 'build'] },
    { name: 'e2e', bin: 'npm', args: ['run', 'e2e'] },
    { name: 'lint', bin: 'npm', args: ['run', 'lint'] },
    { name: 'typecheck', bin: 'npm', args: ['run', 'typecheck'] },
    { name: 'unit', bin: 'vitest', args: ['--grep', '#tag [a] {b} ~'] },
  ]);
});

test('falls back for append assignments, shell builtins, and reserved words', async (t) => {
  const fixture = await makeFixture(t);
  await fixture.write('package.json', JSON.stringify({
    scripts: {
      lint: 'echo lint-complete',
      test: 'test -f package.json',
      build: 'if',
      typecheck: 'FLAGS+=--strict tsc --noEmit',
    },
  }));

  const scan = await scanRepository({ rootDir: fixture.root, changedPaths: ['package.json'] });

  assert.deepEqual(scan.commands.map(({ name, bin, args }) => ({ name, bin, args })), [
    { name: 'build', bin: 'npm', args: ['run', 'build'] },
    { name: 'lint', bin: 'npm', args: ['run', 'lint'] },
    { name: 'typecheck', bin: 'npm', args: ['run', 'typecheck'] },
    { name: 'unit', bin: 'npm', args: ['run', 'test'] },
  ]);
});
