import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bundleEvidence } from './evidenceBundler.js';

test('evidence redacts credentials and records generated patches', () => {
  const bundle = bundleEvidence({
    results: [{
      id: 'HTTP-001',
      title: 'request',
      risk: 'high',
      status: 'passed',
      evidence: {
        http: [{
          method: 'POST',
          url: 'https://example.test',
          durationMs: 2,
          requestHeaders: { authorization: 'Bearer secret', cookie: 'sid=secret' },
          response: { token: 'secret' },
        }],
      },
    }],
    generated: [{ relativePath: 'tests/recall.spec.ts', content: 'test("recall", () => {})', purpose: 'test' }],
  });

  const text = JSON.stringify(bundle);
  assert.doesNotMatch(text, /Bearer secret|sid=secret/);
  assert.match(bundle.generatedPatch, /tests\/recall\.spec\.ts/);
});
