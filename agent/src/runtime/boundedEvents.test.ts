import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BoundedAgentEvents } from './boundedEvents.js';

test('bounded events retain one truncation warning and critical outcomes', () => {
  const events = new BoundedAgentEvents(3, 500);
  for (let index = 0; index < 20; index += 1) {
    events.push({ type: 'thought', text: `低-${index}-${'x'.repeat(80)}`, at: new Date().toISOString() });
  }
  events.push({ type: 'permission', id: 'tool-1', action: 'mutation', outcome: 'denied', at: new Date().toISOString() });
  events.push({ type: 'error', message: 'primary error', at: new Date().toISOString() });

  const snapshot = events.snapshot();
  assert(snapshot.length <= 3);
  assert(Buffer.byteLength(JSON.stringify(snapshot), 'utf8') <= 500);
  assert.equal(snapshot.filter((event) => event.type === 'warning'
    && /events truncated/i.test(event.message)).length, 1);
  assert(snapshot.some((event) => event.type === 'permission' && event.outcome === 'denied'));
  assert(snapshot.some((event) => event.type === 'error'));
});

test('newest critical outcome replaces an older outcome when capacity is exhausted', () => {
  const events = new BoundedAgentEvents(2, 500);
  events.push({ type: 'thought', text: 'x'.repeat(300), at: new Date().toISOString() });
  events.push({ type: 'permission', id: 'tool-1', action: 'mutation', outcome: 'denied', at: new Date().toISOString() });
  events.push({ type: 'error', message: 'authoritative primary error', at: new Date().toISOString() });

  const snapshot = events.snapshot();
  assert.equal(snapshot.filter((event) => event.type === 'warning'
    && /events truncated/i.test(event.message)).length, 1);
  assert(snapshot.some((event) => event.type === 'error' && event.message.includes('authoritative')));
});
