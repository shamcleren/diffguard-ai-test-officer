import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildIsolatedTestCommand, executeNativeProjectMatrixItem, resolveNativeTestWorkdir, selectNativeTestCommand } from './nativeProjectExecutor.js';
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

test('resolveNativeTestWorkdir uses nearest Go module for changed files', async () => {
  const repoDir = await mkdtemp(join(tmpdir(), 'diffguard-module-'));
  await mkdir(join(repoDir, 'pkg/bkmonitorbeat/tasks/dmesg'), { recursive: true });
  await writeFile(join(repoDir, 'pkg/bkmonitorbeat/go.mod'), 'module example.com/bkmonitorbeat\n');

  const workdir = await resolveNativeTestWorkdir(repoDir, {
    diffText: '',
    changedPaths: ['pkg/bkmonitorbeat/tasks/dmesg/event.go'],
    rawInput: { contractPath: 'ai-test.yaml', mode: 'execute', outDir: 'reports' },
  });

  assert.equal(workdir, join(repoDir, 'pkg/bkmonitorbeat'));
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
      outDir: 'reports',
    },
    source: {
      type: 'github-pr',
      url: 'https://github.com/TencentBlueKing/bkmonitor-datalink/pull/1389',
      title: 'real pr',
    },
  };
}
