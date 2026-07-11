import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CanonicalJsonError, stringifyCanonicalJson } from './canonicalJson.js';

test('stringifyCanonicalJson emits deterministic lossless JSON with Unicode', () => {
  assert.equal(
    stringifyCanonicalJson({ z: '雪', a: ['🙂', { beta: true, alpha: null }] }),
    '{"a":["🙂",{"alpha":null,"beta":true}],"z":"雪"}',
  );
});

test('stringifyCanonicalJson rejects nested values JSON.stringify would omit or coerce', () => {
  const rejected: unknown[] = [
    { nested: undefined },
    { nested: () => 'value' },
    { nested: Symbol('value') },
    { nested: 1n },
    { nested: Number.NaN },
    { nested: Number.POSITIVE_INFINITY },
    { nested: Number.NEGATIVE_INFINITY },
    { nested: new Date('2026-01-01T00:00:00.000Z') },
  ];

  for (const value of rejected) {
    assert.throws(() => stringifyCanonicalJson(value), CanonicalJsonError);
  }
});

test('stringifyCanonicalJson rejects cyclic objects', () => {
  const cyclic: { self?: unknown } = {};
  cyclic.self = cyclic;

  assert.throws(() => stringifyCanonicalJson(cyclic), CanonicalJsonError);
});

test('stringifyCanonicalJson rejects sparse arrays instead of coercing holes to null', () => {
  const sparse = new Array(1);

  assert.throws(() => stringifyCanonicalJson(sparse), CanonicalJsonError);
});

test('stringifyCanonicalJson rejects toJSON accessors without invoking them', () => {
  const value = Object.defineProperty({}, 'toJSON', {
    enumerable: true,
    get() { throw new Error('must not execute'); },
  });

  assert.throws(() => stringifyCanonicalJson(value), CanonicalJsonError);
});

test('stringifyCanonicalJson preserves an own __proto__ JSON key', () => {
  const value = Object.create(null) as Record<string, unknown>;
  value.__proto__ = 'plain-data';

  assert.equal(stringifyCanonicalJson(value), '{"__proto__":"plain-data"}');
});

test('stringifyCanonicalJson rejects negative zero at root and nested positions', () => {
  for (const value of [-0, { nested: -0 }, [-0]]) {
    assert.throws(() => stringifyCanonicalJson(value), CanonicalJsonError);
  }
});

test('stringifyCanonicalJson rejects array accessors without invoking them', () => {
  let getterRuns = 0;
  const array = [] as unknown[];
  Object.defineProperty(array, 0, {
    enumerable: true,
    configurable: true,
    get() { getterRuns += 1; return 'hidden'; },
  });
  array.length = 1;

  assert.throws(() => stringifyCanonicalJson(array), CanonicalJsonError);
  assert.equal(getterRuns, 0);
});
