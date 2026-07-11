export class CanonicalJsonError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CanonicalJsonError';
  }
}

export function stringifyCanonicalJson(value: unknown): string {
  return JSON.stringify(normalize(value, new Set<object>()));
}

function normalize(value: unknown, ancestors: Set<object>): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || Object.is(value, -0)) throw invalid('non-canonical number');
    return value;
  }
  if (typeof value !== 'object') throw invalid(typeof value);
  if (hasToJson(value)) throw invalid('object with toJSON');
  if (ancestors.has(value)) throw invalid('cyclic object');

  ancestors.add(value);
  try {
    if (Array.isArray(value)) return normalizeArray(value, ancestors);
    if (!isPlainObject(value)) throw invalid('non-plain object');
    return normalizeObject(value as Record<string, unknown>, ancestors);
  } finally {
    ancestors.delete(value);
  }
}

function normalizeArray(value: unknown[], ancestors: Set<object>): unknown[] {
  const ownKeys = Reflect.ownKeys(value);
  const expectedKeys = new Set(['length', ...Array.from({ length: value.length }, (_, index) => String(index))]);
  const normalized: unknown[] = [];
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) throw invalid('sparse array');
    const descriptor = Object.getOwnPropertyDescriptor(value, index);
    if (!descriptor || !('value' in descriptor)) throw invalid('array accessor');
    normalized.push(normalize(descriptor.value, ancestors));
  }
  if (ownKeys.some((key) => typeof key !== 'string' || !expectedKeys.has(key))) {
    throw invalid('array with non-element properties');
  }
  return normalized;
}

function normalizeObject(value: Record<string, unknown>, ancestors: Set<object>): Record<string, unknown> {
  const normalized: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  const keys = Reflect.ownKeys(value);
  if (keys.some((key) => typeof key === 'symbol')) throw invalid('symbol-keyed property');

  for (const key of (keys as string[]).sort()) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !('value' in descriptor)) throw invalid('non-data property');
    normalized[key] = normalize(descriptor.value, ancestors);
  }
  return normalized;
}

function isPlainObject(value: object): boolean {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasToJson(value: object): boolean {
  let current: object | null = value;
  while (current) {
    const descriptor = Object.getOwnPropertyDescriptor(current, 'toJSON');
    if (descriptor) {
      if (!('value' in descriptor)) return true;
      return typeof descriptor.value === 'function';
    }
    current = Object.getPrototypeOf(current) as object | null;
  }
  return false;
}

function invalid(kind: string): CanonicalJsonError {
  return new CanonicalJsonError(`Canonical JSON cannot represent ${kind}.`);
}
