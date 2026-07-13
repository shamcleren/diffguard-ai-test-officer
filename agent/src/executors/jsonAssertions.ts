import type { JsonValue, TestPlanItem } from '../planners/testPlan.js';
import { stringifyCanonicalJson } from '../runtime/canonicalJson.js';

export type JsonAssertion = Extract<TestPlanItem['action'], { kind: 'http' }>['assertions'][number]
  | NonNullable<Extract<TestPlanItem['action'], { kind: 'mock' }>['assertions']['body']>[number];

export interface AssertionEvaluation {
  passed: boolean;
  invalid?: boolean;
}

export function parsePlainJson(text: string): JsonValue {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    throw new Error('Response is not valid JSON.');
  }
  assertJsonValue(value, 0, { nodes: 0 });
  return value as JsonValue;
}

export function evaluateJsonAssertion(root: JsonValue, assertion: JsonAssertion): AssertionEvaluation {
  if (assertion.kind === 'status') return { passed: true };
  let target: JsonValue | undefined;
  try {
    target = resolveJsonPointer(root, assertion.path);
  } catch {
    return { passed: false, invalid: true };
  }
  if (target === undefined) return { passed: false };
  if (assertion.kind === 'jsonEquals') return { passed: jsonEqual(target, assertion.equals) };
  if (assertion.kind === 'jsonNumberRange') {
    return {
      passed: typeof target === 'number'
        && (assertion.min === undefined || target >= assertion.min)
        && (assertion.max === undefined || target <= assertion.max),
    };
  }
  if (assertion.kind === 'jsonContains') {
    return { passed: Array.isArray(target) && target.some((entry) => jsonEqual(entry, assertion.value)) };
  }
  if (!isPlainRecord(target)) return { passed: false };
  for (const key of assertion.keys) {
    if (isUnsafeKey(key)) return { passed: false, invalid: true };
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    if (!descriptor?.enumerable || !('value' in descriptor)) return { passed: false };
  }
  return { passed: true };
}

export function resolveJsonPointer(root: JsonValue, pointer: string): JsonValue | undefined {
  if (pointer === '') return root;
  if (!pointer.startsWith('/') || pointer.length > 2_048 || /[\0-\x1f\x7f]/.test(pointer)) {
    throw new Error('JSON pointer is invalid.');
  }
  const rawSegments = pointer.slice(1).split('/');
  if (rawSegments.length > 64) throw new Error('JSON pointer is too deep.');
  let cursor: JsonValue = root;
  for (const raw of rawSegments) {
    if (raw.length > 256 || /~(?![01])/.test(raw)) throw new Error('JSON pointer segment is invalid.');
    const segment = raw.replaceAll('~1', '/').replaceAll('~0', '~');
    if (isUnsafeKey(segment)) throw new Error('JSON pointer segment is unsafe.');
    if (Array.isArray(cursor)) {
      if (!/^(?:0|[1-9][0-9]*)$/.test(segment)) return undefined;
      const index = Number(segment);
      if (!Number.isSafeInteger(index) || index >= cursor.length) return undefined;
      const descriptor = Object.getOwnPropertyDescriptor(cursor, segment);
      if (!descriptor?.enumerable || !('value' in descriptor)) throw new Error('JSON array descriptor is unsafe.');
      cursor = descriptor.value as JsonValue;
      continue;
    }
    if (!isPlainRecord(cursor)) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(cursor, segment);
    if (!descriptor?.enumerable || !('value' in descriptor)) return undefined;
    cursor = descriptor.value as JsonValue;
  }
  return cursor;
}

export function jsonEqual(left: JsonValue, right: JsonValue): boolean {
  try {
    return stringifyCanonicalJson(left) === stringifyCanonicalJson(right);
  } catch {
    return false;
  }
}

function assertJsonValue(value: unknown, depth: number, state: { nodes: number }): void {
  state.nodes += 1;
  if (state.nodes > 10_000 || depth > 32) throw new Error('JSON response exceeds structural limits.');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('JSON response contains a non-finite number.');
    return;
  }
  if (typeof value !== 'object') throw new Error('JSON response contains a non-JSON value.');
  const prototype = Object.getPrototypeOf(value);
  if (Array.isArray(value)) {
    if (prototype !== Array.prototype || value.length > 10_000) throw new Error('JSON response array is invalid.');
  } else if (prototype !== Object.prototype && prototype !== null) {
    throw new Error('JSON response object is invalid.');
  }
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') throw new Error('JSON response symbol keys are invalid.');
    if (Array.isArray(value) && key === 'length') continue;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !('value' in descriptor)) throw new Error('JSON response descriptor is invalid.');
    assertJsonValue(descriptor.value, depth + 1, state);
  }
}

function isPlainRecord(value: JsonValue): value is { [key: string]: JsonValue } {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isUnsafeKey(key: string): boolean {
  return key === '__proto__' || key === 'prototype' || key === 'constructor';
}
