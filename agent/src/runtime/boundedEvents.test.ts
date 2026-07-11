import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BoundedAgentEvents } from './boundedEvents.js';

test('bounded events retain one truncation warning and critical outcomes', () => {
  const events = new BoundedAgentEvents(3, 2_048);
  for (let index = 0; index < 20; index += 1) {
    events.push({ type: 'thought', text: `低-${index}-${'x'.repeat(80)}`, at: new Date().toISOString() });
  }
  events.push({ type: 'permission', id: 'tool-1', action: 'mutation', outcome: 'denied', at: new Date().toISOString() });
  events.push({ type: 'error', message: 'primary error', at: new Date().toISOString() });

  const snapshot = events.snapshot();
  assert(snapshot.length <= 3);
  assert(Buffer.byteLength(JSON.stringify(snapshot), 'utf8') <= 2_048);
  assert.equal(snapshot.filter((event) => event.type === 'warning'
    && /events truncated/i.test(event.message)).length, 1);
  assert(snapshot.some((event) => event.type === 'permission' && event.outcome === 'denied'));
  assert(snapshot.some((event) => event.type === 'error'));
});

test('newest critical outcome replaces an older outcome when capacity is exhausted', () => {
  const events = new BoundedAgentEvents(2, 2_048);
  events.push({ type: 'thought', text: 'x'.repeat(300), at: new Date().toISOString() });
  events.push({ type: 'permission', id: 'tool-1', action: 'mutation', outcome: 'denied', at: new Date().toISOString() });
  events.push({ type: 'error', message: 'authoritative primary error', at: new Date().toISOString() });

  const snapshot = events.snapshot();
  assert.equal(snapshot.filter((event) => event.type === 'warning'
    && /events truncated/i.test(event.message)).length, 1);
  assert(snapshot.some((event) => event.type === 'error' && event.message.includes('authoritative')));
});

test('oversized permission retains bounded UTF-8 prefixes and its outcome', () => {
  const events = new BoundedAgentEvents(2, 2_048);
  const at = new Date().toISOString();
  events.push({
    type: 'permission',
    id: `permission-id-${'😀'.repeat(2_000)}`,
    action: `permission-action-${'界'.repeat(4_000)}`,
    outcome: 'denied',
    at,
  });

  const snapshot = events.snapshot();
  const permission = snapshot.find((event) => event.type === 'permission');
  assert(permission?.type === 'permission');
  assert(permission.id.startsWith('permission-id-😀'));
  assert(permission?.id.endsWith('...[truncated]'));
  assert(permission.action.startsWith('permission-action-界'));
  assert(permission.action.endsWith('...[truncated]'));
  assert.equal(permission.outcome, 'denied');
  assert.equal(permission.at, at);
  assert.doesNotMatch(`${permission.id}${permission.action}`, /\uFFFD/);
  assert.equal(snapshot.filter((event) => event.type === 'warning'
    && /events truncated/i.test(event.message)).length, 1);
  assert(Buffer.byteLength(JSON.stringify(snapshot), 'utf8') <= 2_048);
});

test('oversized error retains a bounded UTF-8 message and timestamp', () => {
  const events = new BoundedAgentEvents(2, 2_048);
  const at = new Date().toISOString();
  events.push({ type: 'error', message: `primary-error-${'😀'.repeat(4_000)}`, at });

  const snapshot = events.snapshot();
  const error = snapshot.find((event) => event.type === 'error');
  assert(error?.type === 'error');
  assert(error.message.startsWith('primary-error-😀'));
  assert(error?.message.endsWith('...[truncated]'));
  assert.equal(error.at, at);
  assert.doesNotMatch(error.message, /\uFFFD/);
  assert.equal(snapshot.filter((event) => event.type === 'warning'
    && /events truncated/i.test(event.message)).length, 1);
  assert(Buffer.byteLength(JSON.stringify(snapshot), 'utf8') <= 2_048);
});
