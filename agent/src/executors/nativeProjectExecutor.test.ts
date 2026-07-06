import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { executeNativeProjectMatrixItem, resolveNativeTestWorkdir, selectNativeTestCommand } from './nativeProjectExecutor.js';
import type { TestMatrixItem } from '../types.js';
import type { CollectedContext } from '../collectors/contextCollector.js';

test('selectNativeTestCommand chooses full Go test command for Go PRs', () => {
  const command = selectNativeTestCommand({
    diffText: '',
    changedPaths: [
      'pkg/bkmonitorbeat/tasks/dmesg/event.go',
      'pkg/bkmonitorbeat/tasks/host_dimension_test.go',
    ],
  });

  assert.equal(command, 'go test ./...');
});

test('executeNativeProjectMatrixItem checks out a GitHub PR and records native test failure', async () => {
  const commands: Array<{ command: string; cwd?: string }> = [];
  const item = await executeNativeProjectMatrixItem({
    item: staticItem(),
    context: prContext(),
    runCommand: async (command, options) => {
      commands.push({ command, cwd: options.cwd });
      return command.includes('go test ./...')
        ? { command, exitCode: 1, stdoutTail: 'FAIL ./pkg/bkmonitorbeat/tasks', stderrTail: '' }
        : { command, exitCode: 0, stdoutTail: '', stderrTail: '' };
    },
    makeTempDir: async () => '/tmp/diffguard-pr-test',
  });

  assert.deepEqual(commands.map((entry) => entry.command), [
    'git clone --depth 1 https://github.com/TencentBlueKing/bkmonitor-datalink.git repo',
    'git fetch origin pull/1389/head:diffguard-pr-1389',
    'git checkout diffguard-pr-1389',
    "docker run --rm --network bridge --env HOME=/tmp --env GOCACHE=/tmp/go-cache --env GOMODCACHE=/tmp/go-mod --env GOPROXY=https://proxy.golang.org,direct --volume /tmp/diffguard-pr-test/repo:/work --workdir /work golang:1.23 bash -lc '/usr/local/go/bin/go test ./...'",
  ]);
  assert.equal(item.status, 'failed');
  assert.equal(item.failureCategory, 'test');
  assert.match(item.runtimeEvidence?.process?.command ?? '', /docker run .*\/usr\/local\/go\/bin\/go test \.\/\.\.\./);
  assert.match(item.failureReason ?? '', /项目原生测试失败/);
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
