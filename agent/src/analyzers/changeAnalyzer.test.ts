import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyzeChange } from './changeAnalyzer.js';

test('analyzeChange keeps generic PR summaries free of demo coupon wording', async () => {
  const analysis = await analyzeChange({
    diffText: 'diff --git a/pkg/query/service.go b/pkg/query/service.go\n+ improve alert query condition',
    changedPaths: ['pkg/query/service.go'],
    rawInput: { diffPath: 'diff', contractPath: 'ai-test.yaml', mode: 'dry-run', browserMock: 'deny', outDir: 'reports' },
  });

  assert.equal(analysis.riskLevel, 'medium');
  assert.equal(analysis.impactedApis.length, 0);
  assert.doesNotMatch(analysis.summary, /优惠券|结算页/);
  assert.match(analysis.summary, /pkg\/query\/service\.go/);
});

test('analyzeChange identifies gateway LLM APIs from auth and BKSecAI diffs', async () => {
  const analysis = await analyzeChange({
    diffText: [
      'diff --git a/src/gateway/aidev_gateway/server.py b/src/gateway/aidev_gateway/server.py',
      '+ async def chat_completion(request):',
      '+ authorization = request.headers.get("authorization")',
      '+ bkaisec_upstream_enabled = True',
      'diff --git a/src/gateway/aidev_gateway/utils.py b/src/gateway/aidev_gateway/utils.py',
      '+ def get_requests_error_message(response):',
    ].join('\n'),
    changedPaths: [
      'src/gateway/aidev_gateway/server.py',
      'src/gateway/aidev_gateway/services.py',
      'src/gateway/aidev_gateway/utils.py',
    ],
    rawInput: { prUrl: 'https://git.woa.com/bkdevtool/bk-aidev/-/merge_requests/505', contractPath: 'ai-test.yaml', mode: 'execute', browserMock: 'deny', outDir: 'reports' },
  });

  assert.equal(analysis.riskLevel, 'high');
  assert.ok(analysis.impactedApis.includes('/openai/v1/chat/completions'));
  assert.ok(analysis.riskReasons.some((reason) => reason.includes('BKSecAI')));
  assert.ok(analysis.riskReasons.some((reason) => reason.includes('错误消息')));
});

test('analyzeChange classifies Vue files and surfaces generic recall-channel semantic risk', async () => {
  const analysis = await analyzeChange({
    diffText: [
      'diff --git a/src/search-setting/index.vue b/src/search-setting/index.vue',
      '+ const recall_channels = ["dense", "bm25"]',
      '+ const score = rrf(denseWeight, bm25Weight)',
    ].join('\n'),
    changedPaths: ['src/search-setting/index.vue', 'src/types/search.ts'],
    rawInput: { contractPath: 'auto', mode: 'dry-run', browserMock: 'deny', outDir: 'reports' },
  });

  assert.equal(analysis.changedFiles[0]?.role, 'frontend');
  assert.equal(analysis.riskLevel, 'high');
  assert.ok(analysis.riskReasons.some((reason) => /recall_channels|dense|bm25|RRF/.test(reason)));
  assert.ok(analysis.impactedJourneys.some((journey) => /recall/i.test(journey)));
});
