import assert from 'node:assert/strict';
import { test } from 'node:test';
import { detectProject } from './projectDetector.js';

test('detectProject infers Python API component from changed Python gateway files', () => {
  const detection = detectProject({
    diffText: 'diff --git a/src/gateway/aidev_gateway/services.py b/src/gateway/aidev_gateway/services.py\n+ authorization',
    changedPaths: [
      'src/gateway/aidev_gateway/services.py',
      'src/gateway/tests/test_services.py',
    ],
    rawInput: {
      prUrl: 'https://git.woa.com/bkdevtool/bk-aidev/-/merge_requests/505',
      contractPath: 'ai-test.yaml',
      mode: 'execute',
      browserMock: 'deny',
      outDir: 'reports',
    },
  });

  assert.equal(detection.primaryRuntime, 'python');
  assert.ok(detection.confidence >= 0.6);
  assert.ok(detection.components.some((component) => component.root === 'src/gateway' && component.runtime === 'python'));
});
