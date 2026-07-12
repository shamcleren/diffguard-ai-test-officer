import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collectGitHubPullRequest } from './pullRequestCollector.js';

test('collectGitHubPullRequest resolves a pulls listing URL to the first open pull request', async () => {
  const requested: string[] = [];
  const result = await collectGitHubPullRequest('https://github.com/TencentBlueKing/bkmonitor-datalink/pulls', {
    fetchImpl: async (url) => {
      requested.push(String(url));
      if (String(url).includes('/pulls?')) {
        return jsonResponse([{ number: 42, title: 'Fix alert rule', body: 'Requirement body' }]);
      }
      if (String(url).endsWith('/pulls/42')) {
        return jsonResponse({ number: 42, title: 'Fix alert rule', body: 'Requirement body' });
      }
      return textResponse('diff --git a/pkg/service.go b/pkg/service.go\n');
    },
  });

  assert.equal(result.number, 42);
  assert.equal(result.requirementText, '# GitHub PR #42: Fix alert rule\n\nRequirement body');
  assert.equal(result.diffText, 'diff --git a/pkg/service.go b/pkg/service.go\n');
  assert.ok(requested.some((url) => url.includes('/repos/TencentBlueKing/bkmonitor-datalink/pulls?')));
});

test('collectGitHubPullRequest accepts a concrete pull request URL', async () => {
  const result = await collectGitHubPullRequest('https://github.com/TencentBlueKing/bkmonitor-datalink/pull/7', {
    fetchImpl: async (url) => {
      if (String(url).endsWith('/pulls/7')) {
        return jsonResponse({
          number: 7,
          title: 'Improve query',
          body: [
            '## 验证',
            '```bash',
            'git diff --check',
            'cd pkg/bkmonitorbeat && go test ./tasks ./tasks/selfstats ./tasks/dmesg',
            'cd pkg/bkmonitorbeat && GOOS=linux go test -c ./tasks/timesync',
            '```',
          ].join('\n'),
          base: { ref: 'master', sha: 'base-sha' },
          head: { ref: 'fix-query', sha: 'head-sha', repo: { clone_url: 'https://github.com/fork/bkmonitor-datalink.git' } },
        });
      }
      return textResponse('diff --git a/a.go b/a.go\n');
    },
  });

  assert.equal(result.number, 7);
  assert.match(result.requirementText, /# GitHub PR #7: Improve query/);
  assert.match(result.requirementText, /cd pkg\/bkmonitorbeat && go test/);
  assert.equal(result.diffText, 'diff --git a/a.go b/a.go\n');
  assert.equal(result.baseRef, 'master');
  assert.equal(result.baseSha, 'base-sha');
  assert.equal(result.headRef, 'fix-query');
  assert.equal(result.headSha, 'head-sha');
  assert.equal(result.headCloneUrl, 'https://github.com/fork/bkmonitor-datalink.git');
  assert.deepEqual(result.validationCommands, [
    'git diff --check',
    'cd pkg/bkmonitorbeat && go test ./tasks ./tasks/selfstats ./tasks/dmesg',
    'cd pkg/bkmonitorbeat && GOOS=linux go test -c ./tasks/timesync',
  ]);
});

test('collectGitHubPullRequest falls back to pulls HTML when GitHub API is rate limited', async () => {
  const result = await collectGitHubPullRequest('https://github.com/TencentBlueKing/bkmonitor-datalink/pulls', {
    fetchImpl: async (url) => {
      const value = String(url);
      if (value.includes('/api.github.com/') || value.includes('/pulls?')) {
        return new Response('rate limited', { status: 403 });
      }
      if (value === 'https://github.com/TencentBlueKing/bkmonitor-datalink/pulls') {
        return textResponse('<a href="/TencentBlueKing/bkmonitor-datalink/pull/99">Improve collector</a>');
      }
      return textResponse('diff --git a/pkg/collector.go b/pkg/collector.go\n');
    },
    ghPrView: async () => {
      throw new Error('gh unavailable');
    },
  });

  assert.equal(result.number, 99);
  assert.equal(result.title, 'Improve collector');
  assert.equal(result.diffText, 'diff --git a/pkg/collector.go b/pkg/collector.go\n');
});

test('collectGitHubPullRequest falls back to gh pr view for rate-limited pull details', async () => {
  const result = await collectGitHubPullRequest('https://github.com/TencentBlueKing/bkmonitor-datalink/pull/1389', {
    fetchImpl: async (url) => {
      const value = String(url);
      if (value.endsWith('/pulls/1389')) return new Response('rate limited', { status: 403 });
      return textResponse('diff --git a/pkg/bkmonitorbeat/tasks/dmesg/event.go b/pkg/bkmonitorbeat/tasks/dmesg/event.go\n');
    },
    ghPrView: async () => ({
      number: 1389,
      title: 'fix: 补齐 system_base 主机目标云区域维度 --story=135843866',
      body: [
        '## 变更说明',
        '- change',
        '',
        '## 验证',
        '- git diff --check',
        '- cd pkg/bkmonitorbeat && go test ./tasks ./tasks/selfstats ./tasks/dmesg',
        '- cd pkg/bkmonitorbeat && GOOS=windows go test -c ./tasks/timesync',
      ].join('\n'),
      baseRefName: 'master',
      baseRefOid: 'base-sha',
      headRefName: 'fix-system-base',
      headRefOid: 'head-sha',
    }),
  });

  assert.equal(result.title, 'fix: 补齐 system_base 主机目标云区域维度 --story=135843866');
  assert.equal(result.baseRef, 'master');
  assert.equal(result.baseSha, 'base-sha');
  assert.equal(result.headRef, 'fix-system-base');
  assert.equal(result.headSha, 'head-sha');
  assert.deepEqual(result.validationCommands, [
    'git diff --check',
    'cd pkg/bkmonitorbeat && go test ./tasks ./tasks/selfstats ./tasks/dmesg',
    'cd pkg/bkmonitorbeat && GOOS=windows go test -c ./tasks/timesync',
  ]);
});

test('collectGitHubPullRequest falls back to gh pr diff when diff download fails', async () => {
  const result = await collectGitHubPullRequest('https://github.com/TencentBlueKing/bkmonitor-datalink/pull/8', {
    fetchImpl: async (url) => {
      if (String(url).endsWith('/pulls/8')) {
        return jsonResponse({ number: 8, title: 'Improve diff', body: '', base: { ref: 'master', sha: 'base' }, head: { sha: 'head' } });
      }
      return new Response('diff unavailable', { status: 503 });
    },
    ghPrDiff: async () => 'diff --git a/pkg/fallback.go b/pkg/fallback.go\n',
  });

  assert.equal(result.diffText, 'diff --git a/pkg/fallback.go b/pkg/fallback.go\n');
  assert.deepEqual(result.validationCommands, []);
});

test('collectGitHubPullRequest rejects non-decimal and unsafe pull number segments', async () => {
  for (const number of ['7junk', '9007199254740992']) {
    await assert.rejects(
      collectGitHubPullRequest(`https://github.com/org/repo/pull/${number}`, {
        fetchImpl: async (url) => String(url).endsWith('.diff')
          ? textResponse('diff --git a/a.ts b/a.ts\n')
          : jsonResponse({ number: 7, title: 'invalid URL accepted', body: '' }),
      }),
      /invalid pull request number/i,
    );
  }
});

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });
}

function textResponse(value: string): Response {
  return new Response(value, { status: 200, headers: { 'content-type': 'text/plain' } });
}
