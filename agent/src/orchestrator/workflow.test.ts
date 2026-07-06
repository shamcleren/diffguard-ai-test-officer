import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decide } from './workflow.js';

test('decide blocks only PR-attributable high-risk failures', () => {
  assert.equal(decide([{ risk: 'high', status: 'failed', failureCategory: 'test' }]), '不建议合并');
  assert.equal(decide([{ risk: 'high', status: 'failed', failureCategory: 'business' }]), '不建议合并');
});

test('decide requires human confirmation for baseline or environment high-risk failures', () => {
  assert.equal(decide([{ risk: 'high', status: 'failed', failureCategory: 'baseline' }]), '需要人工确认');
  assert.equal(decide([{ risk: 'high', status: 'failed', failureCategory: 'environment' }]), '需要人工确认');
});
