import type { JsonValue, TestPlanItem } from '../planners/testPlan.js';
import { normalizeActionResult, type ActionResult, type HttpEvidence, type RequestEvidence } from './actionResult.js';
import { evaluateJsonAssertion, jsonEqual, parsePlainJson } from './jsonAssertions.js';
import type { ActionRunner, ExecutionContext } from './runnerRegistry.js';
import type { SafeHttpTransport } from './safeHttpTransport.js';

const MAX_JOURNAL_REQUESTS = 10_000;

interface JournalRequest {
  method: string;
  path: string;
  body?: JsonValue;
}

export interface MockActionRunnerOptions {
  transport: SafeHttpTransport;
}

export class MockActionRunner implements ActionRunner {
  constructor(private readonly options: MockActionRunnerOptions) {}

  async run(item: TestPlanItem, context: ExecutionContext): Promise<ActionResult> {
    if (item.action.kind !== 'mock') throw new Error('MockActionRunner received a non-mock action.');
    const action = item.action;
    let expectedPath: string;
    try {
      expectedPath = normalizeExpectedPath(action.request.path, action.journalUrl);
    } catch {
      return normalized(failure(item, 'not_run', 'environment', 'Mock request path is not a safe same-origin relative path.'), context);
    }

    let response;
    try {
      response = await this.options.transport.request({
        method: 'GET', url: action.journalUrl, allowedOrigins: context.allowedOrigins,
        networkPolicy: context.networkPolicy, timeoutMs: item.timeoutMs,
        ...(context.signal ? { signal: context.signal } : {}),
      });
    } catch {
      return normalized(failure(item, 'not_run', 'environment', 'Mock request journal could not be read safely.'), context);
    }
    if (response.status < 200 || response.status > 299) {
      return normalized(failure(item, 'not_run', 'environment', 'Mock request journal returned an unsuccessful status.'), context);
    }

    let journalValue: JsonValue;
    let journal: JournalRequest[];
    try {
      journalValue = parsePlainJson(new TextDecoder().decode(response.body));
      journal = parseJournal(journalValue, action.journalUrl);
    } catch {
      return normalized(failure(item, 'not_run', 'environment', 'Mock request journal schema is invalid.'), context);
    }
    const candidates = journal.filter((entry) => entry.method === action.request.method && entry.path === expectedPath);
    const matching = action.request.body === undefined
      ? candidates
      : candidates.filter((entry) => entry.body !== undefined && jsonEqual(entry.body, action.request.body as JsonValue));
    const requestEvidence: RequestEvidence[] = candidates.map((entry) => ({
      method: entry.method, url: action.journalUrl, path: entry.path, ...(entry.body !== undefined ? { body: entry.body } : {}),
      matched: matching.includes(entry),
    }));
    const httpEvidence: HttpEvidence = {
      method: 'GET', url: action.journalUrl, status: response.status, durationMs: response.durationMs,
      responseHeaders: response.headers, response: journalValue,
    };
    const evidence = { http: [httpEvidence], requests: requestEvidence };

    const count = action.assertions.count;
    if (count && (matching.length < count.min || (count.max !== undefined && matching.length > count.max))) {
      return normalized({ ...base(item), status: 'failed', category: 'mock', reason: 'Mock request count assertion failed.', evidence }, context);
    }
    const bodyAssertions = action.assertions.body;
    if (bodyAssertions) {
      if (matching.length === 0 || matching.some((entry) => entry.body === undefined)) {
        return normalized({ ...base(item), status: 'failed', category: 'mock', reason: 'Mock request body evidence is unavailable.', evidence }, context);
      }
      for (const entry of matching) {
        for (const assertion of bodyAssertions) {
          const evaluation = evaluateJsonAssertion(entry.body as JsonValue, assertion);
          if (!evaluation.passed) {
            return normalized({
              ...base(item), status: 'failed', category: evaluation.invalid ? 'test' : 'mock',
              reason: evaluation.invalid ? 'Mock body assertion is invalid.' : 'Mock request body assertion failed.', evidence,
            }, context);
          }
        }
      }
    }
    if (!count && !bodyAssertions) {
      return normalized(failure(item, 'not_run', 'environment', 'Mock action has no substantive deterministic assertion.'), context);
    }
    return normalized({ ...base(item), status: 'passed', evidence }, context);
  }
}

function parseJournal(value: JsonValue, journalUrl: string): JournalRequest[] {
  if (!isRecord(value) || !hasExactKeys(value, ['requests']) || !Array.isArray(value.requests)) {
    throw new Error('Journal root is invalid.');
  }
  if (value.requests.length > MAX_JOURNAL_REQUESTS) throw new Error('Journal request limit exceeded.');
  return value.requests.map((entry) => parseJournalRequest(entry, journalUrl));
}

function parseJournalRequest(value: JsonValue, journalUrl: string): JournalRequest {
  if (!isRecord(value) || !hasOnlyKeys(value, ['method', 'path', 'body'])) throw new Error('Journal request is invalid.');
  if (typeof value.method !== 'string' || !/^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(value.method)) {
    throw new Error('Journal request method is invalid.');
  }
  if (typeof value.path !== 'string') throw new Error('Journal request path is invalid.');
  const path = normalizeExpectedPath(value.path, journalUrl);
  return { method: value.method, path, ...(value.body !== undefined ? { body: value.body } : {}) };
}

function normalizeExpectedPath(path: string, journalUrl: string): string {
  if (!path.startsWith('/') || path.startsWith('//') || /[\0\r\n\\]/.test(path)) throw new Error('Request path must be relative.');
  const journal = new URL(journalUrl);
  const resolved = new URL(path, journal);
  if (resolved.origin !== journal.origin || resolved.username || resolved.password || resolved.hash) throw new Error('Request path must be same-origin.');
  return `${resolved.pathname}${resolved.search}`;
}

function isRecord(value: JsonValue): value is { [key: string]: JsonValue } {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function hasExactKeys(value: { [key: string]: JsonValue }, expected: string[]): boolean {
  const keys = Object.keys(value).sort();
  return keys.length === expected.length && keys.every((key, index) => key === [...expected].sort()[index]);
}

function hasOnlyKeys(value: { [key: string]: JsonValue }, allowed: string[]): boolean {
  const keys = Object.keys(value);
  return keys.includes('method') && keys.includes('path') && keys.every((key) => allowed.includes(key));
}

function base(item: TestPlanItem): Pick<ActionResult, 'id' | 'title' | 'risk'> {
  return { id: item.id, title: item.title, risk: item.risk.level };
}

function failure(
  item: TestPlanItem,
  status: ActionResult['status'],
  category: NonNullable<ActionResult['category']>,
  reason: string,
): ActionResult {
  return { ...base(item), status, category, reason, evidence: {} };
}

function normalized(result: ActionResult, context: ExecutionContext): ActionResult {
  return normalizeActionResult(result, context.diagnosticEnv) as ActionResult;
}
