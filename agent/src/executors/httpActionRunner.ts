import type { JsonValue, TestPlanItem } from '../planners/testPlan.js';
import { stringifyCanonicalJson } from '../runtime/canonicalJson.js';
import { normalizeActionResult, type ActionResult, type HttpEvidence } from './actionResult.js';
import { evaluateJsonAssertion, parsePlainJson } from './jsonAssertions.js';
import type { ActionRunner, ExecutionContext } from './runnerRegistry.js';
import type { SafeHttpTransport } from './safeHttpTransport.js';

export interface HttpActionRunnerOptions {
  transport: SafeHttpTransport;
}

export class HttpActionRunner implements ActionRunner {
  constructor(private readonly options: HttpActionRunnerOptions) {}

  async run(item: TestPlanItem, context: ExecutionContext): Promise<ActionResult> {
    if (item.action.kind !== 'http') throw new Error('HttpActionRunner received a non-HTTP action.');
    const action = item.action;
    let body: string | undefined;
    try {
      body = action.body === undefined ? undefined : stringifyCanonicalJson(action.body);
    } catch {
      return normalized(failure(item, 'not_run', 'test', 'HTTP request body is not canonical JSON.'), context);
    }

    let response;
    try {
      response = await this.options.transport.request({
        method: action.method,
        url: action.url,
        ...(action.headers ? { headers: { ...action.headers } } : {}),
        ...(body !== undefined ? { body } : {}),
        allowedOrigins: context.allowedOrigins,
        networkPolicy: context.networkPolicy,
        timeoutMs: item.timeoutMs,
        ...(context.signal ? { signal: context.signal } : {}),
      });
    } catch {
      return normalized(failure(item, 'not_run', 'environment', 'HTTP request could not be completed safely.'), context);
    }

    const responseText = new TextDecoder('utf-8', { fatal: false }).decode(response.body);
    let parsed: JsonValue | undefined;
    let parseFailed = false;
    try {
      parsed = parsePlainJson(responseText);
    } catch {
      parseFailed = true;
    }
    const httpEvidence: HttpEvidence = {
      method: action.method,
      url: action.url,
      status: response.status,
      durationMs: response.durationMs,
      ...(action.headers ? { requestHeaders: redactHeaders(action.headers) } : {}),
      responseHeaders: redactHeaders(response.headers),
      ...(action.body !== undefined ? { request: action.body } : {}),
      response: parsed ?? responseText,
    };
    const evidence = { http: [httpEvidence] };

    for (const assertion of action.assertions) {
      if (assertion.kind === 'status') {
        if (response.status !== assertion.equals) {
          return normalized({ ...base(item), status: 'failed', category: 'test', reason: 'HTTP status assertion failed.', evidence }, context);
        }
        continue;
      }
      if (parseFailed || parsed === undefined) {
        return normalized({ ...base(item), status: 'failed', category: 'test', reason: 'HTTP JSON assertions require a valid JSON response.', evidence }, context);
      }
      const evaluation = evaluateJsonAssertion(parsed, assertion);
      if (!evaluation.passed) {
        return normalized({
          ...base(item),
          status: 'failed',
          category: evaluation.invalid ? 'test' : 'business',
          reason: evaluation.invalid ? 'HTTP JSON assertion is invalid.' : 'HTTP JSON assertion failed.',
          evidence,
        }, context);
      }
    }
    return normalized({ ...base(item), status: 'passed', evidence }, context);
  }
}

function redactHeaders(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).map(([name, value]) => [
    name.toLowerCase(),
    /authorization|cookie|token|api[-_]?key|secret|password/i.test(name) ? '[REDACTED]' : value,
  ]));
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
