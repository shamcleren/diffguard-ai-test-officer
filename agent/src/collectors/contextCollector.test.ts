import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collectContext } from './contextCollector.js';

test('collectContext preserves GitHub pull number and exact checkout metadata', async () => {
  const context = await collectContext({
    prUrl: 'https://github.com/org/repo/pull/42',
    contractPath: 'ai-test.yaml',
    mode: 'execute',
    browserMock: 'deny',
    outDir: 'reports',
  }, {
    collectGitHubPullRequest: async () => ({
      owner: 'org',
      repo: 'repo',
      number: 42,
      url: 'https://github.com/org/repo/pull/42',
      title: 'Change',
      requirementText: '# Change',
      diffText: 'diff --git a/a.ts b/a.ts\n',
      baseRef: 'main',
      baseSha: 'base-sha',
      headRef: 'feature',
      headSha: 'head-sha',
      headCloneUrl: 'https://github.com/fork/repo.git',
      validationCommands: [],
    }),
  });

  assert.equal(context.source?.prNumber, 42);
  assert.equal(context.source?.baseRef, 'main');
  assert.equal(context.source?.baseSha, 'base-sha');
  assert.equal(context.source?.headRef, 'feature');
  assert.equal(context.source?.headSha, 'head-sha');
  assert.equal(context.source?.headCloneUrl, 'https://github.com/fork/repo.git');
});

test('collectContext records the local repository root', async () => {
  const context = await collectContext({
    diffPath: import.meta.filename,
    repoRoot: '/explicit/repo',
    contractPath: 'ai-test.yaml',
    mode: 'execute',
    browserMock: 'deny',
    outDir: 'reports',
  });

  assert.equal(context.source?.repoRoot, '/explicit/repo');
});

test('collectContext preserves GitLab merge request checkout metadata', async () => {
  const context = await collectContext({
    prUrl: 'https://git.woa.com/bkdevtool/bk-aidev/-/merge_requests/505',
    contractPath: 'ai-test.yaml',
    mode: 'execute',
    browserMock: 'deny',
    outDir: 'reports',
  }, {
    collectGitLabMergeRequest: async () => ({
      host: 'git.woa.com',
      projectPath: 'bkdevtool/bk-aidev',
      iid: 505,
      url: 'https://git.woa.com/bkdevtool/bk-aidev/-/merge_requests/505',
      title: 'BKSecAI',
      requirementText: '# GitLab MR !505: BKSecAI',
      diffText: 'diff --git a/src/gateway/a.py b/src/gateway/a.py\n',
      cloneUrl: 'https://git.woa.com/bkdevtool/bk-aidev.git',
      baseRef: '2.2.2',
      baseSha: 'base-sha',
      headRef: 'dev/story',
      headSha: 'head-sha',
      headCloneUrl: 'https://git.woa.com/fork/bk-aidev.git',
      validationCommands: ['make test'],
    }),
  });

  assert.equal(context.source?.type, 'gitlab-mr');
  assert.equal(context.source?.mrNumber, 505);
  assert.equal(context.source?.cloneUrl, 'https://git.woa.com/bkdevtool/bk-aidev.git');
  assert.equal(context.source?.baseRef, '2.2.2');
  assert.equal(context.source?.headRef, 'dev/story');
  assert.equal(context.source?.headCloneUrl, 'https://git.woa.com/fork/bk-aidev.git');
  assert.deepEqual(context.changedPaths, ['src/gateway/a.py']);
});
