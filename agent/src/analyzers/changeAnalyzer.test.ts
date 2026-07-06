import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyzeChange } from './changeAnalyzer.js';

test('analyzeChange keeps generic PR summaries free of demo coupon wording', async () => {
  const analysis = await analyzeChange({
    diffText: 'diff --git a/pkg/query/service.go b/pkg/query/service.go\n+ improve alert query condition',
    changedPaths: ['pkg/query/service.go'],
    rawInput: { diffPath: 'diff', contractPath: 'ai-test.yaml', mode: 'dry-run', outDir: 'reports' },
  });

  assert.equal(analysis.riskLevel, 'medium');
  assert.equal(analysis.impactedApis.length, 0);
  assert.doesNotMatch(analysis.summary, /优惠券|结算页/);
  assert.match(analysis.summary, /pkg\/query\/service\.go/);
});
