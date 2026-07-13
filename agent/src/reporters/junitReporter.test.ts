import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateJUnit } from './junitReporter.js';
import type { ActionResult } from '../executors/actionResult.js';

test('generateJUnit emits one escaped testcase per action with status and evidence links', () => {
  const xml = generateJUnit([
    {
      id: 'HTTP-001',
      title: 'response <script>alert("x")</script>',
      risk: 'high',
      status: 'failed',
      category: 'business',
      reason: 'actual < expected',
      evidence: { files: [{ kind: 'trace', path: 'artifacts/trace.zip' }] },
    },
    {
      id: 'BROWSER-001',
      title: 'browser gap',
      risk: 'high',
      status: 'not_run',
      category: 'environment',
      reason: 'Browser environment unavailable',
      evidence: {},
    },
    {
      id: 'MOCK-001',
      title: 'mock pass',
      risk: 'low',
      status: 'passed',
      evidence: {},
    },
  ] satisfies ActionResult[]);

  assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
  assert.match(xml, /tests="3"/);
  assert.match(xml, /classname="HTTP-001"/);
  assert.match(xml, /&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt;/);
  assert.match(xml, /type="business"/);
  assert.match(xml, /trace\.zip/);
  assert.match(xml, /<skipped message="Browser environment unavailable"\/>/);
});

test('generateJUnit redacts credentials and bounds evidence output', () => {
  const xml = generateJUnit([{
    id: 'HTTP-002',
    title: 'header safety',
    risk: 'medium',
    status: 'passed',
    evidence: {
      http: [{
        method: 'GET',
        url: 'https://example.test',
        durationMs: 1,
        requestHeaders: { authorization: 'Bearer secret', cookie: 'sid=secret' },
        response: { token: 'secret' },
      }],
    },
  }]);

  assert.doesNotMatch(xml, /Bearer secret|sid=secret/);
  assert.match(xml, /REDACTED/);
});
