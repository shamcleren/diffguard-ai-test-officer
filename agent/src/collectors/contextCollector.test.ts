import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collectContext } from './contextCollector.js';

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
      validationCommands: ['make test'],
    }),
  });

  assert.equal(context.source?.type, 'gitlab-mr');
  assert.equal(context.source?.cloneUrl, 'https://git.woa.com/bkdevtool/bk-aidev.git');
  assert.equal(context.source?.baseRef, '2.2.2');
  assert.equal(context.source?.headRef, 'dev/story');
  assert.deepEqual(context.changedPaths, ['src/gateway/a.py']);
});
