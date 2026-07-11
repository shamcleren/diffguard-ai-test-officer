import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OperationControl } from './operationControl.js';

test('deadline interrupts an unresolved operation immediately', async () => {
  const control = new OperationControl(20, new Error('deadline'));
  const startedAt = Date.now();
  await assert.rejects(control.race(new Promise(() => undefined)), /deadline/);
  assert(Date.now() - startedAt < 100);
  control.finish();
});

test('first local cancellation is authoritative and idempotent', async () => {
  const control = new OperationControl(1_000, new Error('deadline'));
  assert.equal(control.interrupt(new Error('first reason')), true);
  assert.equal(control.interrupt(new Error('second reason')), false);
  await assert.rejects(control.race(Promise.resolve('late success')), /first reason/);
  control.finish();
});
