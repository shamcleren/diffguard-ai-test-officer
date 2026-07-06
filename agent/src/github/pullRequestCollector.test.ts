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
        return jsonResponse({ number: 7, title: 'Improve query', body: '' });
      }
      return textResponse('diff --git a/a.go b/a.go\n');
    },
  });

  assert.equal(result.number, 7);
  assert.equal(result.requirementText, '# GitHub PR #7: Improve query');
  assert.equal(result.diffText, 'diff --git a/a.go b/a.go\n');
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
  });

  assert.equal(result.number, 99);
  assert.equal(result.title, 'Improve collector');
  assert.equal(result.diffText, 'diff --git a/pkg/collector.go b/pkg/collector.go\n');
});

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });
}

function textResponse(value: string): Response {
  return new Response(value, { status: 200, headers: { 'content-type': 'text/plain' } });
}
