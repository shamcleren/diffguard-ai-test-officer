import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  buildIsolatedTestCommand,
  executeNativeProjectMatrixItem,
  executeNativeProjectMatrixItems,
  resolveNativeTestWorkdir,
  selectNativeTestCommand,
} from './nativeProjectExecutor.js';
import type { TestMatrixItem } from '../types.js';
import type { CollectedContext } from '../collectors/contextCollector.js';

test('selectNativeTestCommand chooses focused Go test command for changed Go packages', () => {
  const command = selectNativeTestCommand({
    diffText: '',
    changedPaths: [
      'pkg/bkmonitorbeat/tasks/dmesg/event.go',
      'pkg/bkmonitorbeat/tasks/host_dimension_test.go',
    ],
  });

  assert.equal(command, 'go test ./tasks/dmesg ./tasks');
});

test('selectNativeTestCommand derives Go package tests from diff instead of PR body commands', () => {
  const command = selectNativeTestCommand({
    diffText: '',
    changedPaths: [
      'pkg/bkmonitorbeat/tasks/dmesg/event.go',
      'pkg/bkmonitorbeat/tasks/host_dimension_test.go',
      'pkg/bkmonitorbeat/tasks/selfstats/gather.go',
      'pkg/bkmonitorbeat/tasks/timesync/gather.go',
    ],
    source: {
      type: 'github-pr',
      url: 'https://github.com/TencentBlueKing/bkmonitor-datalink/pull/1389',
      title: 'real pr',
      validationCommands: [
        'git diff --check',
        'cd pkg/bkmonitorbeat && go test ./tasks ./tasks/selfstats ./tasks/dmesg',
        'cd pkg/bkmonitorbeat && GOOS=linux go test -c ./tasks/timesync',
      ],
    },
  });

  assert.equal(command, 'go test ./tasks/dmesg ./tasks ./tasks/selfstats ./tasks/timesync');
});

test('executeNativeProjectMatrixItem checks out a GitHub PR and records native test failure', async () => {
  const commands: Array<{ command: string; cwd?: string }> = [];
  const item = await executeNativeProjectMatrixItem({
    item: staticItem(),
    context: prContext(),
    runCommand: async (command, options) => {
      commands.push({ command, cwd: options.cwd });
      return command.includes('go test ./tasks/dmesg')
        ? { command, exitCode: 1, stdoutTail: 'FAIL ./pkg/bkmonitorbeat/tasks', stderrTail: '' }
        : { command, exitCode: 0, stdoutTail: '', stderrTail: '' };
    },
    makeTempDir: async () => '/tmp/diffguard-pr-test',
  });

  assert.deepEqual(commands.map((entry) => entry.command), [
    'git clone --depth 1 https://github.com/TencentBlueKing/bkmonitor-datalink.git repo',
    'git fetch origin pull/1389/head:diffguard-pr-1389',
    'git checkout diffguard-pr-1389',
    "docker run --rm --network bridge --env HOME=/tmp --env PATH=/usr/local/go/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin --env GOCACHE=/tmp/go-cache --env GOMODCACHE=/tmp/go-mod --env GOPROXY=https://proxy.golang.org,direct --volume /tmp/diffguard-pr-test/repo:/work --workdir /work golang:1.23 bash -c '/usr/local/go/bin/go test ./tasks/dmesg'",
  ]);
  assert.equal(item.status, 'failed');
  assert.equal(item.failureCategory, 'test');
  assert.match(item.runtimeEvidence?.process?.command ?? '', /docker run .*\/usr\/local\/go\/bin\/go test \.\/tasks\/dmesg/);
  assert.match(item.failureReason ?? '', /项目原生测试失败/);
});

test('buildIsolatedTestCommand keeps go available for PR body commands', () => {
  const command = buildIsolatedTestCommand(
    'cd pkg/bkmonitorbeat && go test ./tasks',
    '/tmp/repo',
    '.',
  );

  assert.match(command, /--env PATH=\/usr\/local\/go\/bin:/);
  assert.match(command, / bash -c /);
  assert.match(command, /cd pkg\/bkmonitorbeat && go test \.\/tasks/);
});

test('buildIsolatedTestCommand runs uv pytest commands inside a Python sandbox', () => {
  const command = buildIsolatedTestCommand(
    'uv run pytest tests/test_services.py',
    '/tmp/repo',
    'src/gateway',
    { MYSQL_HOST: 'host.docker.internal', MYSQL_PORT: '3307' },
  );

  assert.match(command, /^docker run --rm /);
  assert.match(command, /ghcr\.io\/astral-sh\/uv:python3\.11-bookworm/);
  assert.match(command, /--workdir \/work\/src\/gateway/);
  assert.match(command, /--env MYSQL_HOST/);
  assert.match(command, /--env MYSQL_PORT/);
  assert.match(command, /uv run pytest tests\/test_services\.py/);
});

test('selectNativeTestCommand chooses focused pytest files under the detected Python project root', () => {
  const command = selectNativeTestCommand({
    diffText: '',
    changedPaths: [
      'src/gateway/aidev_gateway/services.py',
      'src/gateway/tests/test_services.py',
      'src/gateway/tests/test_gateway_server_utils.py',
    ],
  }, 'src/gateway');

  assert.equal(command, 'uv run pytest tests/test_services.py tests/test_gateway_server_utils.py');
});

test('executeNativeProjectMatrixItem checks out a GitLab MR and runs matrix commands on base and head', async () => {
  const commands: string[] = [];
  const item = await executeNativeProjectMatrixItem({
    item: {
      ...staticItem(),
      commands: ['uv run pytest tests/test_services.py'],
      workdir: 'src/gateway',
    },
    context: {
      diffText: 'diff --git a/src/gateway/aidev_gateway/services.py b/src/gateway/aidev_gateway/services.py',
      changedPaths: ['src/gateway/aidev_gateway/services.py', 'src/gateway/tests/test_services.py'],
      rawInput: {
        prUrl: 'https://git.woa.com/bkdevtool/bk-aidev/-/merge_requests/505',
        contractPath: 'ai-test.yaml',
        mode: 'execute',
        browserMock: 'deny',
        outDir: 'reports',
      },
      source: {
        type: 'gitlab-mr',
        url: 'https://git.woa.com/bkdevtool/bk-aidev/-/merge_requests/505',
        title: 'BKSecAI',
        cloneUrl: 'https://git.woa.com/bkdevtool/bk-aidev.git',
        baseRef: '2.2.2',
        headRef: 'dev/1070093903135652903-bkaisec-sensitive-switch',
        baseSha: 'base-sha',
        headSha: 'head-sha',
      },
    },
    runCommand: async (command) => {
      commands.push(command);
      return { command, exitCode: 0, stdoutTail: '', stderrTail: '' };
    },
    makeTempDir: async () => '/tmp/diffguard-gitlab-test',
  });

  assert.deepEqual(commands, [
    'git clone --no-checkout https://git.woa.com/bkdevtool/bk-aidev.git repo',
    'git fetch --depth 1 origin 2.2.2',
    'git checkout base-sha',
    "docker run --rm --network bridge --env HOME=/tmp --volume /tmp/diffguard-gitlab-test/repo:/work --workdir /work/src/gateway ghcr.io/astral-sh/uv:python3.11-bookworm bash -c 'uv run pytest tests/test_services.py'",
    'git clean -fdx',
    'git fetch --depth 1 origin dev/1070093903135652903-bkaisec-sensitive-switch',
    'git checkout head-sha',
    "docker run --rm --network bridge --env HOME=/tmp --volume /tmp/diffguard-gitlab-test/repo:/work --workdir /work/src/gateway ghcr.io/astral-sh/uv:python3.11-bookworm bash -c 'uv run pytest tests/test_services.py'",
  ]);
  assert.equal(item.status, 'passed');
  assert.equal(item.runtimeEvidence?.processes?.length, 2);
  assert.equal(item.runtimeEvidence?.processes?.[0]?.stage, 'base');
  assert.equal(item.runtimeEvidence?.processes?.[1]?.stage, 'head');
});

test('executeNativeProjectMatrixItem checks out GitLab head before detecting Python workdir', async () => {
  const root = await mkdtemp(join(tmpdir(), 'diffguard-gitlab-detect-'));
  await mkdir(join(root, 'repo/src/gateway/tests'), { recursive: true });
  await writeFile(join(root, 'repo/src/gateway/pyproject.toml'), '[project]\nname = "gateway"\n');
  const commands: string[] = [];

  const item = await executeNativeProjectMatrixItem({
    item: staticItem(),
    context: {
      diffText: 'diff --git a/src/gateway/aidev_gateway/services.py b/src/gateway/aidev_gateway/services.py',
      changedPaths: ['src/gateway/aidev_gateway/services.py', 'src/gateway/tests/test_services.py'],
      rawInput: {
        prUrl: 'https://git.woa.com/bkdevtool/bk-aidev/-/merge_requests/505',
        contractPath: 'ai-test.yaml',
        mode: 'execute',
        browserMock: 'deny',
        outDir: 'reports',
      },
      source: {
        type: 'gitlab-mr',
        url: 'https://git.woa.com/bkdevtool/bk-aidev/-/merge_requests/505',
        title: 'BKSecAI',
        cloneUrl: 'https://git.woa.com/bkdevtool/bk-aidev.git',
        baseRef: '2.2.2',
        headRef: 'dev/story',
        baseSha: 'base-sha',
        headSha: 'head-sha',
      },
    },
    runCommand: async (command) => {
      commands.push(command);
      return { command, exitCode: 0, stdoutTail: '', stderrTail: '' };
    },
    makeTempDir: async () => root,
  });

  assert.deepEqual(commands, [
    'git clone --no-checkout https://git.woa.com/bkdevtool/bk-aidev.git repo',
    'git fetch --depth 1 origin dev/story',
    'git checkout head-sha',
    'git fetch --depth 1 origin 2.2.2',
    'git checkout base-sha',
    `docker run --rm --network bridge --env HOME=/tmp --volume ${root}/repo:/work --workdir /work/src/gateway ghcr.io/astral-sh/uv:python3.11-bookworm bash -c 'uv run pytest tests/test_services.py'`,
    'git clean -fdx',
    'git fetch --depth 1 origin dev/story',
    'git checkout head-sha',
    `docker run --rm --network bridge --env HOME=/tmp --volume ${root}/repo:/work --workdir /work/src/gateway ghcr.io/astral-sh/uv:python3.11-bookworm bash -c 'uv run pytest tests/test_services.py'`,
  ]);
  assert.equal(item.status, 'passed');
});

test('executeNativeProjectMatrixItem provisions isolated MySQL env for Django tests without leaking values in command', async () => {
  const root = await mkdtemp(join(tmpdir(), 'diffguard-gitlab-mysql-'));
  await mkdir(join(root, 'repo/src/gateway/config'), { recursive: true });
  await mkdir(join(root, 'repo/src/gateway/tests'), { recursive: true });
  await writeFile(join(root, 'repo/src/gateway/pyproject.toml'), '[project]\nname = "gateway"\n');
  await writeFile(join(root, 'repo/src/gateway/config/dev.py'), 'DATABASES = {"default": {"HOST": env.str("MYSQL_HOST", "localhost")}}\n');
  const commands: Array<{ command: string; env?: Record<string, string> }> = [];

  const item = await executeNativeProjectMatrixItem({
    item: staticItem(),
    context: {
      diffText: 'diff --git a/src/gateway/tests/test_services.py b/src/gateway/tests/test_services.py',
      changedPaths: ['src/gateway/tests/test_services.py'],
      rawInput: {
        prUrl: 'https://git.woa.com/bkdevtool/bk-aidev/-/merge_requests/505',
        contractPath: 'ai-test.yaml',
        mode: 'execute',
        browserMock: 'deny',
        outDir: 'reports',
      },
      source: {
        type: 'gitlab-mr',
        cloneUrl: 'https://git.woa.com/bkdevtool/bk-aidev.git',
        baseRef: '2.2.2',
        headRef: 'dev/story',
        baseSha: 'base-sha',
        headSha: 'head-sha',
      },
    },
    runCommand: async (command, options) => {
      commands.push({ command, env: options.env });
      if (command.startsWith('docker run --rm -d --name diffguard-mysql-')) {
        return { command, exitCode: 0, stdoutTail: 'container-id\n' };
      }
      if (command.startsWith('docker inspect ')) {
        return {
          command,
          exitCode: 0,
          stdoutTail: '{"3306/tcp":[{"HostPort":"3307"}]}',
        };
      }
      if (command.startsWith('sh -c ')) return { command, exitCode: 0, stdoutTail: 'mysqld is alive\n' };
      return { command, exitCode: 0, stdoutTail: '', stderrTail: '' };
    },
    makeTempDir: async () => root,
  });

  const dockerTestRuns = commands.filter((entry) => entry.command.startsWith('docker run --rm --network '));
  assert.equal(dockerTestRuns.length, 2);
  assert.match(dockerTestRuns[0]?.command ?? '', /--env MYSQL_HOST/);
  assert.match(dockerTestRuns[0]?.command ?? '', /--env MYSQL_PASSWORD/);
  assert.doesNotMatch(dockerTestRuns[0]?.command ?? '', /MYSQL_PASSWORD=/);
  assert.equal(dockerTestRuns[0]?.env?.MYSQL_HOST, 'host.docker.internal');
  assert.equal(dockerTestRuns[0]?.env?.MYSQL_PORT, '3307');
  assert.equal(dockerTestRuns[0]?.env?.MYSQL_USER, 'root');
  assert.match(dockerTestRuns[0]?.env?.MYSQL_PASSWORD ?? '', /^diffguard/);
  assert.equal(dockerTestRuns[0]?.env?.MYSQL_NAME, 'diffguard');
  assert.ok(commands.some((entry) => entry.command.startsWith('docker stop diffguard-mysql-')));
  assert.equal(item.status, 'passed');
});

test('executeNativeProjectMatrixItem reports baseline failures as human-confirmation instead of PR failures', async () => {
  const commands: string[] = [];
  let testRuns = 0;
  const item = await executeNativeProjectMatrixItem({
    item: staticItem(),
    context: {
      ...prContext(),
      source: {
        type: 'github-pr',
        url: 'https://github.com/TencentBlueKing/bkmonitor-datalink/pull/1389',
        title: 'real pr',
        baseSha: 'base-sha',
        headSha: 'head-sha',
        validationCommands: ['cd pkg/bkmonitorbeat && GOOS=windows go test -c ./tasks/timesync'],
      },
    },
    runCommand: async (command) => {
      commands.push(command);
      if (command.includes('go test ./tasks/dmesg')) {
        testRuns += 1;
        return { command, exitCode: 1, stdoutTail: testRuns === 1 ? 'base FAIL' : 'head FAIL', stderrTail: '' };
      }
      return { command, exitCode: 0, stdoutTail: '', stderrTail: '' };
    },
    makeTempDir: async () => '/tmp/diffguard-pr-test',
  });

  assert.equal(testRuns, 2);
  assert.ok(commands.some((command) => command === 'git checkout base-sha'));
  assert.ok(commands.some((command) => command === 'git checkout head-sha'));
  assert.equal(item.status, 'failed');
  assert.equal(item.failureCategory, 'baseline');
  assert.match(item.failureReason ?? '', /基线/);
  assert.equal(item.runtimeEvidence?.processes?.length, 2);
  assert.equal(item.runtimeEvidence?.processes?.[0]?.stage, 'base');
  assert.equal(item.runtimeEvidence?.processes?.[1]?.stage, 'head');
});

test('executeNativeProjectMatrixItem retries transient git fetch failures', async () => {
  let headFetchAttempts = 0;
  const item = await executeNativeProjectMatrixItem({
    item: staticItem(),
    context: {
      ...prContext(),
      source: {
        type: 'github-pr',
        url: 'https://github.com/TencentBlueKing/bkmonitor-datalink/pull/1389',
        title: 'real pr',
        baseSha: 'base-sha',
        headSha: 'head-sha',
        validationCommands: ['cd pkg/bkmonitorbeat && GOOS=windows go test -c ./tasks/timesync'],
      },
    },
    runCommand: async (command) => {
      if (command === 'git fetch --depth 1 origin pull/1389/head') {
        headFetchAttempts += 1;
        if (headFetchAttempts === 1) {
          return { command, exitCode: 128, stdoutTail: '', stderrTail: 'tlsv1 alert protocol version' };
        }
      }
      return { command, exitCode: 0, stdoutTail: '', stderrTail: '' };
    },
    makeTempDir: async () => '/tmp/diffguard-pr-test',
  });

  assert.equal(headFetchAttempts, 2);
  assert.equal(item.status, 'passed');
});

test('executeNativeProjectMatrixItems reuses native execution for equivalent static items', async () => {
  const commands: string[] = [];
  const items = await executeNativeProjectMatrixItems({
    items: [
      staticItem(),
      { ...staticItem(), id: 'RISK-AUTH-001', claim: 'authorization header 专项验证。' },
      { ...staticItem(), id: 'RISK-BKAISEC-001', claim: 'BKSecAI 内容检查专项验证。' },
    ],
    context: {
      ...prContext(),
      source: {
        type: 'github-pr',
        url: 'https://github.com/TencentBlueKing/bkmonitor-datalink/pull/1389',
        title: 'real pr',
        baseSha: 'base-sha',
        headSha: 'head-sha',
      },
    },
    runCommand: async (command) => {
      commands.push(command);
      return { command, exitCode: 0, stdoutTail: '1 passed', stderrTail: '' };
    },
    makeTempDir: async () => '/tmp/diffguard-pr-batch-test',
  });

  assert.equal(commands.filter((command) => command.startsWith('git clone ')).length, 1);
  assert.equal(commands.filter((command) => command.includes('go test ./tasks/dmesg')).length, 2);
  assert.deepEqual(items.map((item) => item.id), ['G-001', 'RISK-AUTH-001', 'RISK-BKAISEC-001']);
  assert.deepEqual(items.map((item) => item.status), ['passed', 'passed', 'passed']);
  assert.equal(items[1]?.runtimeEvidence?.processes?.length, 2);
  assert.equal(items[2]?.runtimeEvidence?.processes?.[1]?.stage, 'head');
});

test('resolveNativeTestWorkdir uses nearest Go module for changed files', async () => {
  const repoDir = await mkdtemp(join(tmpdir(), 'diffguard-module-'));
  await mkdir(join(repoDir, 'pkg/bkmonitorbeat/tasks/dmesg'), { recursive: true });
  await writeFile(join(repoDir, 'pkg/bkmonitorbeat/go.mod'), 'module example.com/bkmonitorbeat\n');

  const workdir = await resolveNativeTestWorkdir(repoDir, {
    diffText: '',
    changedPaths: ['pkg/bkmonitorbeat/tasks/dmesg/event.go'],
    rawInput: { contractPath: 'ai-test.yaml', mode: 'execute', browserMock: 'deny', outDir: 'reports' },
  });

  assert.equal(workdir, join(repoDir, 'pkg/bkmonitorbeat'));
});

test('resolveNativeTestWorkdir uses nearest Python project root for changed tests', async () => {
  const repoDir = await mkdtemp(join(tmpdir(), 'diffguard-python-module-'));
  await mkdir(join(repoDir, 'src/gateway/tests'), { recursive: true });
  await writeFile(join(repoDir, 'src/gateway/pyproject.toml'), '[project]\nname = "gateway"\n');

  const workdir = await resolveNativeTestWorkdir(repoDir, {
    diffText: '',
    changedPaths: [
      'src/gateway/aidev_gateway/services.py',
      'src/gateway/tests/test_services.py',
    ],
    rawInput: { contractPath: 'ai-test.yaml', mode: 'execute', browserMock: 'deny', outDir: 'reports' },
  });

  assert.equal(workdir, join(repoDir, 'src/gateway'));
});

function staticItem(): TestMatrixItem {
  return {
    id: 'G-001',
    source: 'diff',
    claim: '变更文件需要执行项目原生测试或静态检查。',
    risk: 'high',
    layers: ['static'],
    method: 'run native tests',
    oracle: 'exit code 0',
    evidenceRequired: ['process_log'],
    status: 'not_run',
  };
}

function prContext(): CollectedContext {
  return {
    diffText: 'diff --git a/pkg/bkmonitorbeat/tasks/dmesg/event.go b/pkg/bkmonitorbeat/tasks/dmesg/event.go',
    changedPaths: ['pkg/bkmonitorbeat/tasks/dmesg/event.go'],
    rawInput: {
      prUrl: 'https://github.com/TencentBlueKing/bkmonitor-datalink/pull/1389',
      contractPath: 'ai-test.yaml',
      mode: 'execute',
      browserMock: 'deny',
      outDir: 'reports',
    },
    source: {
      type: 'github-pr',
      url: 'https://github.com/TencentBlueKing/bkmonitor-datalink/pull/1389',
      title: 'real pr',
    },
  };
}
