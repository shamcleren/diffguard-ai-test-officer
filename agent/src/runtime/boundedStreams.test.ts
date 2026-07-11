import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BoundedTextAccumulator, boundedNdJsonInput } from './boundedStreams.js';

test('structured output accounting uses UTF-8 bytes and joins chunks once', () => {
  const output = new BoundedTextAccumulator(8);
  output.append('🙂');
  output.append('abc');

  assert.equal(output.text(), '🙂abc');
  assert.throws(() => output.append('zz'), /structured output exceeded 8 bytes/i);
});

test('NDJSON input rejects an over-limit unterminated line before forwarding it', async () => {
  const encoder = new TextEncoder();
  const input = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('12345'));
      controller.enqueue(encoder.encode('67890'));
      controller.close();
    },
  });
  const reader = boundedNdJsonInput(input, 8).getReader();

  await assert.rejects(async () => {
    while (!(await reader.read()).done) {
      // Drain the bounded stream.
    }
  }, /ACP stdout line exceeded 8 bytes/i);
});
