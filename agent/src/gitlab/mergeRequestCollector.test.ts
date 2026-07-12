import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collectGitLabMergeRequest } from './mergeRequestCollector.js';

test('collectGitLabMergeRequest reads merge request metadata and diff from GitLab API', async () => {
  const requested: Array<{ url: string; token?: string }> = [];

  const result = await collectGitLabMergeRequest('https://git.woa.com/bkdevtool/bk-aidev/-/merge_requests/505', {
    token: 'token-1',
    fetchImpl: async (url, init) => {
      requested.push({
        url: String(url),
        token: init?.headers instanceof Headers
          ? init.headers.get('private-token') ?? undefined
          : (init?.headers as Record<string, string> | undefined)?.['private-token'],
      });

      if (String(url).endsWith('/merge_requests/505')) {
        return jsonResponse({
          iid: 505,
          title: 'feat: BKSecAI sensitive switch',
          description: [
            '## 验证',
            '```bash',
            'make test path=./tests/test_gateway_server_utils.py',
            '```',
          ].join('\n'),
          source_branch: 'dev/1070093903135652903-bkaisec-sensitive-switch',
          target_branch: '2.2.2',
          source_project_id: 202,
          sha: 'head-sha',
          diff_refs: {
            base_sha: 'base-sha',
            head_sha: 'head-sha',
            start_sha: 'target-sha',
          },
        });
      }

      if (String(url).endsWith('/projects/202')) {
        return jsonResponse({ id: 202, path_with_namespace: 'fork/bk-aidev', https_url_to_repo: 'https://git.woa.com/fork/bk-aidev.git' });
      }

      return jsonResponse({
        changes: [{
          old_path: 'src/gateway/aidev_gateway/services.py',
          new_path: 'src/gateway/aidev_gateway/services.py',
          new_file: false,
          deleted_file: false,
          renamed_file: false,
          diff: '@@ -1 +1 @@\n-old\n+new\n',
        }],
      });
    },
  });

  assert.equal(result.projectPath, 'bkdevtool/bk-aidev');
  assert.equal(result.iid, 505);
  assert.equal(result.cloneUrl, 'https://git.woa.com/bkdevtool/bk-aidev.git');
  assert.equal(result.baseRef, '2.2.2');
  assert.equal(result.headRef, 'dev/1070093903135652903-bkaisec-sensitive-switch');
  assert.equal(result.baseSha, 'base-sha');
  assert.equal(result.headSha, 'head-sha');
  assert.equal(result.headCloneUrl, 'https://git.woa.com/fork/bk-aidev.git');
  assert.match(result.diffText, /diff --git a\/src\/gateway\/aidev_gateway\/services\.py b\/src\/gateway\/aidev_gateway\/services\.py/);
  assert.match(result.requirementText, /GitLab MR !505/);
  assert.deepEqual(result.validationCommands, ['make test path=./tests/test_gateway_server_utils.py']);
  assert.ok(requested.every((entry) => entry.token === 'token-1'));
});

test('collectGitLabMergeRequest falls back to Gongfeng GitLab v3 API when v4 is unavailable', async () => {
  const requested: string[] = [];

  const result = await collectGitLabMergeRequest('https://git.woa.com/bkdevtool/bk-aidev/-/merge_requests/505', {
    token: 'token-1',
    fetchImpl: async (url) => {
      requested.push(String(url));
      if (String(url).includes('/api/v4/')) {
        return new Response('not found', { status: 404 });
      }
      if (String(url).endsWith('/merge_requests/505')) {
        return jsonResponse({
          iid: 505,
          title: 'fallback',
          description: '',
          source_branch: 'source',
          target_branch: 'target',
          sha: 'head-sha',
          diff_refs: { base_sha: 'base-sha', head_sha: 'head-sha' },
        });
      }
      return jsonResponse({
        changes: [{
          old_path: 'a.py',
          new_path: 'a.py',
          diff: '@@ -1 +1 @@\n-a\n+b\n',
        }],
      });
    },
  });

  assert.ok(requested.some((url) => url.includes('/api/v4/')));
  assert.ok(requested.some((url) => url.includes('/api/v3/')));
  assert.equal(result.title, 'fallback');
  assert.match(result.diffText, /diff --git a\/a\.py b\/a\.py/);
});

test('collectGitLabMergeRequest resolves Gongfeng iid through project search and builds diff from git', async () => {
  const requested: string[] = [];
  const commands: Array<{ command: string; cwd: string }> = [];

  const result = await collectGitLabMergeRequest('https://git.woa.com/bkdevtool/bk-aidev/-/merge_requests/505', {
    apiBaseUrl: 'https://git.woa.com/api/v3',
    token: 'token-1',
    makeTempDir: async () => '/tmp/diffguard-mr-test',
    runCommand: async (command, options) => {
      commands.push({ command, cwd: options.cwd });
      if (command.startsWith('git diff ')) {
        return {
          command,
          exitCode: 0,
          stdout: 'diff --git a/tests/test_gateway_server_utils.py b/tests/test_gateway_server_utils.py\n@@ -1 +1 @@\n-old\n+new\n',
        };
      }
      return { command, exitCode: 0 };
    },
    fetchImpl: async (url) => {
      requested.push(String(url));

      if (String(url).endsWith('/projects/bkdevtool%2Fbk-aidev/merge_requests/505')) {
        return new Response('not found', { status: 404 });
      }
      if (String(url).endsWith('/projects?search=bk-aidev&per_page=20')) {
        return jsonResponse([{
          id: 1614651,
          path_with_namespace: 'bkdevtool/bk-aidev',
          https_url_to_repo: 'https://git.woa.com/bkdevtool/bk-aidev.git',
        }]);
      }
      if (String(url).endsWith('/projects/1614651/merge_requests?iid=505&per_page=5')) {
        return jsonResponse([{
          id: 25859012,
          iid: 505,
          title: 'feat: sensitive switch',
          description: [
            '## 验证',
            '```bash',
            'make test path=./tests/test_gateway_server_utils.py',
            '```',
          ].join('\n'),
          source_branch: 'dev/story',
          target_branch: '2.2.2',
          base_commit: 'base-sha',
          target_commit: 'base-sha',
          source_commit: 'head-sha',
        }]);
      }
      if (String(url).includes('/merge_requests/') && String(url).endsWith('/changes')) {
        return new Response('not found', { status: 404 });
      }

      return new Response('unexpected request', { status: 500 });
    },
  });

  assert.ok(requested.some((url) => url.endsWith('/projects?search=bk-aidev&per_page=20')));
  assert.ok(requested.some((url) => url.endsWith('/projects/1614651/merge_requests?iid=505&per_page=5')));
  assert.equal(result.baseRef, '2.2.2');
  assert.equal(result.headRef, 'dev/story');
  assert.equal(result.baseSha, 'base-sha');
  assert.equal(result.headSha, 'head-sha');
  assert.equal(result.cloneUrl, 'https://git.woa.com/bkdevtool/bk-aidev.git');
  assert.deepEqual(result.validationCommands, ['make test path=./tests/test_gateway_server_utils.py']);
  assert.match(result.diffText, /diff --git a\/tests\/test_gateway_server_utils\.py b\/tests\/test_gateway_server_utils\.py/);
  assert.deepEqual(commands, [
    { command: "git clone --no-checkout 'https://git.woa.com/bkdevtool/bk-aidev.git' repo", cwd: '/tmp/diffguard-mr-test' },
    { command: "git fetch --depth 1 origin '2.2.2'", cwd: '/tmp/diffguard-mr-test/repo' },
    { command: "git fetch --depth 1 origin 'dev/story'", cwd: '/tmp/diffguard-mr-test/repo' },
    { command: "git diff --no-ext-diff --find-renames 'base-sha' 'head-sha'", cwd: '/tmp/diffguard-mr-test/repo' },
  ]);
});

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });
}
