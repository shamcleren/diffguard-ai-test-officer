import { mkdir, lstat, realpath, unlink } from 'node:fs/promises';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { dirname, relative, resolve, sep } from 'node:path';
import { chromium } from '@playwright/test';
import type { JsonValue, TestPlanItem } from '../planners/testPlan.js';
import { stringifyCanonicalJson } from '../runtime/canonicalJson.js';
import { normalizeActionResult, type ActionResult, type FileEvidence, type RequestEvidence } from './actionResult.js';
import { evaluateJsonAssertion, parsePlainJson } from './jsonAssertions.js';
import type { ActionRunner, BrowserService, ExecutionContext } from './runnerRegistry.js';
import { isAllowedNetworkAddress } from './safeHttpTransport.js';

const MAX_REQUESTS = 128;
const MAX_REQUEST_BODY_BYTES = 256 * 1024;
const MAX_ROUTE_BODY_BYTES = 256 * 1024;
const MAX_ROUTE_HEADERS = 64;
const MAX_ROUTE_HEADER_VALUE = 4_096;
const MAX_PATTERN = 4_096;
const MAX_EVIDENCE_FILE_BYTES = 8 * 1024 * 1024;
const MAX_STEPS = 100;
const MAX_ROUTE_MOCKS = 50;
const ABSOLUTE_URL = /^[Hh][Tt][Tt][Pp][Ss]?:\/\/[^\u0000-\u0020\u007f\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+$/u;
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** Deliberately small structural seam. Tests can supply a fake without launching Chromium. */
export interface BrowserProvider {
  launch(options: { headless: true; hostResolverRules?: string; pinnedAddress?: string }): Promise<BrowserLike>;
}

export interface BrowserLike {
  newContext(options: { baseURL: string; serviceWorkers: 'block'; recordVideo?: { dir: string } }): Promise<BrowserContextLike>;
  close(): Promise<void>;
}

export interface BrowserContextLike {
  newPage(): Promise<PageLike>;
  route(pattern: string, handler: (route: RouteLike) => void | Promise<void>): Promise<unknown>;
  routeWebSocket(pattern: string, handler: (route: WebSocketRouteLike) => void | Promise<void>): Promise<unknown>;
  close(): Promise<void>;
  tracing?: TracingLike;
}

export interface TracingLike {
  start(options?: { screenshots?: boolean; snapshots?: boolean }): Promise<void>;
  stop(options?: { path?: string }): Promise<void>;
}

export interface PageLike {
  goto(url: string, options?: { timeout?: number; waitUntil?: string }): Promise<unknown>;
  locator(selector: string, options?: Record<string, unknown>): LocatorLike;
  getByRole?(role: string, options?: { name?: string }): LocatorLike;
  getByText?(text: string): LocatorLike;
  getByLabel?(text: string): LocatorLike;
  getByPlaceholder?(text: string): LocatorLike;
  getByTestId?(testId: string): LocatorLike;
  screenshot(options: { path: string; timeout?: number; fullPage?: boolean }): Promise<unknown>;
  on?(event: 'request' | 'console' | 'pageerror', listener: PageEventListener): void;
  off?(event: 'request' | 'console' | 'pageerror', listener: PageEventListener): void;
  video?(): VideoLike | undefined;
  close(): Promise<void>;
}

export type PageEventListener = (value: RequestLike | ConsoleLike | PageErrorLike) => void;

export interface VideoLike {
  path(): Promise<string>;
}
export interface ConsoleLike {
  type(): string;
  text(): string;
}
export interface PageErrorLike {
  message: string;
}

export interface LocatorLike {
  click(options?: { timeout?: number }): Promise<void>;
  fill(value: string, options?: { timeout?: number }): Promise<void>;
  isVisible(options?: { timeout?: number }): Promise<boolean>;
  isHidden(options?: { timeout?: number }): Promise<boolean>;
  textContent(options?: { timeout?: number }): Promise<string | null>;
}

export interface RequestLike {
  url(): string;
  method(): string;
  postData?(): string | null;
}

export interface RouteLike {
  request?(): RequestLike;
  fulfill(options: { status: number; headers?: Record<string, string>; body?: string }): Promise<void>;
  continue(): Promise<void>;
  abort(errorCode?: string): Promise<void>;
}

export interface WebSocketRouteLike {
  close(options?: { code?: number; reason?: string }): Promise<void>;
}

export interface BrowserActionRunnerOptions {
  provider?: BrowserProvider;
  maxRequests?: number;
  /** DNS seam used before launch and again for every navigation/request destination. */
  resolve?: (hostname: string) => Promise<readonly { address: string }[]>;
}

const defaultProvider: BrowserProvider = {
  launch: ({ headless, hostResolverRules }) => chromium.launch({
    headless,
    ...(hostResolverRules ? { args: ['--host-resolver-rules', hostResolverRules] } : {}),
  }),
};

export class BrowserActionRunner implements ActionRunner {
  private readonly provider: BrowserProvider;
  private readonly maxRequests: number;
  private readonly resolveHost: (hostname: string) => Promise<readonly { address: string }[]>;

  constructor(options: BrowserActionRunnerOptions = {}) {
    this.provider = options.provider ?? defaultProvider;
    this.maxRequests = options.maxRequests ?? MAX_REQUESTS;
    this.resolveHost = options.resolve ?? (async (hostname) => (await lookup(stripIpv6Brackets(hostname), { all: true, verbatim: true })).map((entry) => ({ address: entry.address })));
    if (!Number.isSafeInteger(this.maxRequests) || this.maxRequests <= 0 || this.maxRequests > MAX_REQUESTS) {
      throw new Error('Browser request evidence limit is invalid.');
    }
  }

  async run(item: TestPlanItem, context: ExecutionContext): Promise<ActionResult> {
    if (item.action.kind !== 'browser') throw new Error('BrowserActionRunner received a non-browser action.');
    const action = item.action;
    let base: URL;
    let allowedOrigins: Set<string>;
    try {
      base = parseBaseUrl(action.baseUrl);
      allowedOrigins = parseAllowedOrigins(context.allowedOrigins);
      if (!allowedOrigins.has(base.origin)) throw new Error('Browser base origin is not allowed.');
      assertNetworkAddress(base.hostname, context.networkPolicy.allowPrivate);
      validateBrowserAction(action, base);
    } catch {
      return normalized(failure(item, 'not_run', 'environment', 'Browser action URL or policy is not allowed.'), context);
    }

    let scope: DeadlineScope;
    try {
      scope = createDeadline(item.timeoutMs, context.signal);
    } catch {
      return normalized(failure(item, 'not_run', 'environment', 'Browser timeout is invalid.'), context);
    }
    let provider: BrowserProvider;
    try {
      provider = context.browser === undefined ? this.provider : providerFromUnknown(context.browser);
    } catch {
      scope.dispose();
      return normalized(failure(item, 'not_run', 'environment', 'Browser provider is unavailable.'), context);
    }
    let browser: BrowserLike | undefined;
    let browserContext: BrowserContextLike | undefined;
    let page: PageLike | undefined;
    let traceStarted = false;
    let result: ActionResult = failure(item, 'not_run', 'environment', 'Browser action could not be completed safely.');
    const files: FileEvidence[] = [];
    const requests: RequestEvidence[] = [];
    const consoleEvidence: Array<{ level: string; text: string }> = [];
    const requestListeners: Array<{ event: 'request' | 'console' | 'pageerror'; listener: (value: RequestLike | ConsoleLike | PageErrorLike) => void }> = [];
    let collectRequests = true;
    let collectDiagnostics = true;
    let videoDir: string | undefined;
    let video: VideoLike | undefined;
    let service: Awaited<ReturnType<BrowserService['start']>> | undefined;
    let pinnedAddress: string | undefined;
    let hostResolverRules: string | undefined;
    let cleanupPromise: Promise<void> | undefined;
    const closeOwned = async (): Promise<void> => {
      if (cleanupPromise) return cleanupPromise;
      cleanupPromise = (async () => {
        const closers: Array<() => Promise<void>> = [
          ...(page ? [() => page!.close()] : []),
          ...(browserContext ? [() => browserContext!.close()] : []),
          ...(browser ? [() => browser!.close()] : []),
        ];
        // Playwright finalizes page video while its context closes. Keep the
        // lifecycle ordered (page → context → browser), while bounding each
        // untrusted close operation so one hung resource cannot skip the rest.
        for (const close of closers) {
          await settleCleanup(Promise.resolve().then(close), 5_000);
        }
      })();
      return cleanupPromise;
    };
    const onAbort = (): void => { void closeOwned(); };
    scope.signal.addEventListener('abort', onAbort, { once: true });

    try {
      throwIfAborted(scope.signal);
      pinnedAddress = await this.assertResolvedHost(base.hostname, context.networkPolicy.allowPrivate, scope.signal, this.resolveHost);
      hostResolverRules = pinnedAddress === undefined ? undefined : createHostResolverRules(base.hostname, pinnedAddress);
      assertBrowserProvider(provider);
      if (action.start) {
        if (!context.browserService) throw new BrowserEnvironmentError();
        assertBrowserService(context.browserService);
        service = await raceAbortOwned(context.browserService.start(action.start, { signal: scope.signal, timeoutMs: item.timeoutMs, baseUrl: action.baseUrl }), scope.signal, (value) => Promise.resolve().then(() => value.stop()));
        assertBrowserServiceHandle(service);
        await raceAbort(service.waitForReady(), scope.signal);
      }
      const videoPath = await safeArtifactPath(context.evidenceRoot, item.id, 'video-placeholder.webm');
      videoDir = dirname(videoPath);
      browser = await raceAbortOwned(provider.launch({ headless: true, ...(hostResolverRules ? { hostResolverRules } : {}), ...(pinnedAddress ? { pinnedAddress } : {}) }), scope.signal, (value) => value.close());
      assertBrowser(browser);
      browserContext = await raceAbortOwned(browser.newContext({ baseURL: action.baseUrl, serviceWorkers: 'block', recordVideo: { dir: videoDir } }), scope.signal, (value) => value.close());
      assertBrowserContext(browserContext);
      await raceAbort(this.installRoutes(browserContext, action.routeMocks, base, allowedOrigins, context.networkPolicy.allowPrivate, scope.signal, this.resolveHost, pinnedAddress), scope.signal);
      if (!browserContext.tracing) throw new Error('Browser tracing is unavailable.');
      traceStarted = true;
      await raceAbort(browserContext.tracing.start({ screenshots: true, snapshots: true }), scope.signal);
      page = await raceAbortOwned(browserContext.newPage(), scope.signal, (value) => value.close());
      assertPage(page);
      video = page.video?.();
      const onRequest = (request: RequestLike): void => {
        if (!collectRequests) return;
        const evidence = requestEvidence(request, base, context.networkPolicy.allowPrivate);
        if (evidence && requests.length < this.maxRequests) requests.push(evidence);
      };
      if (page.on) {
        page.on('request', onRequest as PageEventListener);
        requestListeners.push({ event: 'request', listener: onRequest as PageEventListener });
        const onConsole = (entry: ConsoleLike | RequestLike | PageErrorLike): void => {
          if (!collectDiagnostics || !isConsoleLike(entry) || consoleEvidence.length >= 128) return;
          consoleEvidence.push({ level: entry.type(), text: boundConsoleText(entry.text()) });
        };
        const onPageError = (entry: ConsoleLike | RequestLike | PageErrorLike): void => {
          if (!collectDiagnostics || !isPageErrorLike(entry) || consoleEvidence.length >= 128) return;
          consoleEvidence.push({ level: 'pageerror', text: boundConsoleText(entry.message) });
        };
        page.on('console', onConsole);
        page.on('pageerror', onPageError);
        requestListeners.push({ event: 'console', listener: onConsole as PageEventListener }, { event: 'pageerror', listener: onPageError as PageEventListener });
      }
      await this.executeSteps(action.steps, page, base, allowedOrigins, requests, scope, context.networkPolicy.allowPrivate, this.resolveHost, pinnedAddress);
      if (wantsEvidence(item, 'browser-screenshot')) {
        const screenshotPath = await safeArtifactPath(context.evidenceRoot, item.id, 'screenshot.png');
        await raceAbort(page.screenshot({ path: screenshotPath, timeout: remainingMs(scope.deadline) }), scope.signal);
        if (await isBoundedEvidenceFile(screenshotPath, context.evidenceRoot)) files.push({ kind: 'screenshot', path: screenshotPath });
        else await removeEvidenceFile(screenshotPath, context.evidenceRoot);
      }
      result = { ...baseResult(item), status: 'passed', evidence: { requests, ...(consoleEvidence.length > 0 ? { console: consoleEvidence } : {}) } };
    } catch (error) {
      const category = scope.signal.aborted ? 'environment' : error instanceof BrowserAssertionError ? error.category : 'environment';
      const status: ActionResult['status'] = scope.signal.aborted || category === 'environment' ? 'not_run' : 'failed';
      result = { ...baseResult(item), status, category, reason: scope.signal.aborted ? 'Browser action was aborted or timed out.' : error instanceof BrowserAssertionError ? error.message : 'Browser action could not be completed safely.', evidence: { requests, ...(consoleEvidence.length > 0 ? { console: consoleEvidence } : {}) } };
      if (page && !scope.signal.aborted) {
        try {
          const screenshotPath = await safeArtifactPath(context.evidenceRoot, item.id, 'screenshot.png');
          const completed = await settleValue(Promise.resolve().then(() => page!.screenshot({ path: screenshotPath, timeout: remainingMs(scope.deadline) })).then(() => true), boundedCleanupMs(scope.deadline));
          if (completed === true && await isBoundedEvidenceFile(screenshotPath, context.evidenceRoot)) files.push({ kind: 'screenshot', path: screenshotPath });
          else await removeEvidenceFile(screenshotPath, context.evidenceRoot);
        } catch { /* evidence failures never mask the action result */ }
      }
    } finally {
      collectRequests = false;
      collectDiagnostics = false;
      for (const { event, listener } of requestListeners) page?.off?.(event, listener);
      if (browserContext?.tracing && traceStarted) {
        try {
          const tracePath = await safeArtifactPath(context.evidenceRoot, item.id, 'trace.zip');
          await settleCleanup(Promise.resolve().then(() => browserContext!.tracing!.stop({ path: tracePath })), boundedCleanupMs(scope.deadline));
          if (wantsEvidence(item, 'browser-trace') && await isBoundedEvidenceFile(tracePath, context.evidenceRoot)) files.push({ kind: 'trace', path: tracePath });
          else await removeEvidenceFile(tracePath, context.evidenceRoot);
        } catch { /* trace shutdown is best effort but always attempted */ }
      }
      await closeOwned();
      if (video) {
        try {
          const path = await settleValue(Promise.resolve().then(() => video!.path()), boundedCleanupMs(scope.deadline));
          if (path !== undefined) {
            if (result.status === 'failed' && await isBoundedEvidenceFile(path, context.evidenceRoot)) files.push({ kind: 'video', path });
            else await removeEvidenceFile(path, context.evidenceRoot);
          }
        } catch { /* video is optional evidence */ }
      }
      // A service implementation is an optional external seam: contain both
      // synchronous throws and rejected cleanup promises so they never mask
      // the action result.
      if (service) await settleCleanup(Promise.resolve().then(() => service!.stop()), 5_000);
      scope.dispose();
    }
    result.evidence = { ...result.evidence, ...(files.length > 0 ? { files } : {}) };
    return normalized(result, context);
  }

  private async assertResolvedHost(hostname: string, allowPrivate: boolean, signal: AbortSignal, resolver: (hostname: string) => Promise<readonly { address: string }[]>, pinnedAddress?: string): Promise<string | undefined> {
    if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
      if (!allowPrivate) throw new BrowserEnvironmentError();
      return undefined;
    }
    const addresses = await raceAbort(resolver(stripIpv6Brackets(hostname)), signal);
    if (addresses.length === 0 || addresses.some((entry) => !isAllowedNetworkAddress(entry.address, { allowPrivate }))) {
      throw new BrowserEnvironmentError();
    }
    const firstAddress = addresses[0];
    if (!firstAddress) throw new BrowserEnvironmentError();
    const selected = pinnedAddress === undefined ? firstAddress.address : pinnedAddress;
    if (pinnedAddress !== undefined && !addresses.some((entry) => normalizeAddress(entry.address) === normalizeAddress(pinnedAddress))) throw new BrowserEnvironmentError();
    return selected;
  }

  private async installRoutes(
    browserContext: BrowserContextLike,
    routeMocks: Extract<TestPlanItem['action'], { kind: 'browser' }>['routeMocks'],
    base: URL,
    allowedOrigins: Set<string>,
    allowPrivate: boolean,
    signal: AbortSignal,
    resolver: (hostname: string) => Promise<readonly { address: string }[]>,
    pinnedAddress?: string,
  ): Promise<void> {
    const mocks = routeMocks.map((mock) => ({ ...mock, pattern: parsePattern(mock.urlPattern, base, allowedOrigins) }));
    for (const mock of mocks) {
      if (mock.body !== undefined && Buffer.byteLength(stringifyCanonicalJson(mock.body), 'utf8') > MAX_ROUTE_BODY_BYTES) throw new Error('Browser route mock body is too large.');
      validateHeaders(mock.headers);
    }
      await browserContext.route('**/*', async (route) => {
      try {
        const request = route.request?.();
        if (!request) { await route.abort('blockedbyclient'); return; }
        const requestUrl = parseRequestUrl(request.url());
        if (requestUrl.origin !== base.origin || !allowedOrigins.has(requestUrl.origin) || !isHostAllowed(requestUrl.hostname, allowPrivate)) {
          await route.abort('blockedbyclient');
          return;
        }
        await this.assertResolvedHost(requestUrl.hostname, allowPrivate, signal, resolver, pinnedAddress);
        const mock = mocks.find((candidate) => (candidate.method === undefined || candidate.method === request.method().toUpperCase()) && matchesPattern(candidate.pattern, requestUrl));
        if (!mock) { await route.continue(); return; }
        const body = mock.body === undefined ? undefined : stringifyCanonicalJson(mock.body);
        const headers = body === undefined ? mock.headers : { ...(mock.headers ?? {}), ...(Object.keys(mock.headers ?? {}).some((name) => name.toLowerCase() === 'content-type') ? {} : { 'content-type': 'application/json' }) };
        await route.fulfill({ status: mock.status, ...(headers ? { headers } : {}), ...(body !== undefined ? { body } : {}) });
      } catch {
        await route.abort('blockedbyclient').catch(() => undefined);
      }
      });
    await browserContext.routeWebSocket('**/*', async (webSocket) => {
      await webSocket.close({ code: 1008, reason: 'Browser WebSocket traffic is denied by policy.' }).catch(() => undefined);
    });
  }

  private async executeSteps(
    steps: Extract<TestPlanItem['action'], { kind: 'browser' }>['steps'],
    page: PageLike,
    base: URL,
    allowedOrigins: Set<string>,
    requests: RequestEvidence[],
    scope: DeadlineScope,
    allowPrivate: boolean,
    resolver: (hostname: string) => Promise<readonly { address: string }[]>,
    pinnedAddress?: string,
  ): Promise<void> {
    for (const step of steps) {
      throwIfAborted(scope.signal);
      const timeout = remainingMs(scope.deadline);
      if (step.op === 'goto') {
        const target = resolveRelativePath(step.path, base);
        if (!allowedOrigins.has(target.origin) || !isHostAllowed(target.hostname, allowPrivate)) throw new BrowserEnvironmentError();
        await this.assertResolvedHost(target.hostname, allowPrivate, scope.signal, resolver, pinnedAddress);
        await raceAbort(page.goto(target.toString(), { timeout, waitUntil: 'domcontentloaded' }), scope.signal);
        continue;
      }
      if (step.op === 'click') { await raceAbort(this.locator(page, step.locator).click({ timeout }), scope.signal); continue; }
      if (step.op === 'fill') { await raceAbort(this.locator(page, step.locator).fill(step.value, { timeout }), scope.signal); continue; }
      if (step.op === 'assertVisible') {
        if (!await raceAbort(this.locator(page, step.locator).isVisible({ timeout }), scope.signal)) throw new BrowserAssertionError('business', 'Browser visibility assertion failed.');
        continue;
      }
      if (step.op === 'assertHidden') {
        if (!await raceAbort(this.locator(page, step.locator).isHidden({ timeout }), scope.signal)) throw new BrowserAssertionError('business', 'Browser hidden-state assertion failed.');
        continue;
      }
      if (step.op === 'assertText') {
        const text = await raceAbort(this.locator(page, step.locator).textContent({ timeout }), scope.signal);
        if (text !== step.value) throw new BrowserAssertionError('business', 'Browser text assertion failed.');
        continue;
      }
      if (step.op === 'assertRequestJson') {
        const pattern = parsePattern(step.urlPattern, base, allowedOrigins);
        await this.assertRequestJson(page, pattern, step.path, step.equals, requests, scope, base, allowPrivate, resolver, pinnedAddress);
      }
    }
  }

  private locator(page: PageLike, locator: Extract<TestPlanItem['action'], { kind: 'browser' }>['steps'][number] extends infer S ? S extends { locator: infer L } ? L : never : never): LocatorLike {
    if (locator.by === 'role' && page.getByRole) return page.getByRole(locator.value, locator.name === undefined ? {} : { name: locator.name });
    if (locator.by === 'text' && page.getByText) return page.getByText(locator.value);
    if (locator.by === 'label' && page.getByLabel) return page.getByLabel(locator.value);
    if (locator.by === 'placeholder' && page.getByPlaceholder) return page.getByPlaceholder(locator.value);
    if (locator.by === 'testId' && page.getByTestId) return page.getByTestId(locator.value);
    return page.locator(locator.by === 'css' ? locator.value : `${locator.by}:${locator.value}`);
  }

  private async assertRequestJson(page: PageLike, pattern: Pattern, path: string, equals: JsonValue, requests: RequestEvidence[], scope: DeadlineScope, base: URL, allowPrivate: boolean, resolver: (hostname: string) => Promise<readonly { address: string }[]>, pinnedAddress?: string): Promise<void> {
    const assertion = { kind: 'jsonEquals' as const, path, equals };
    const check = async (request: RequestLike): Promise<boolean> => {
      const url = parseRequestUrl(request.url());
      if (url.origin !== base.origin || !isHostAllowed(url.hostname, allowPrivate) || !matchesPattern(pattern, url)) return false;
      await this.assertResolvedHost(url.hostname, allowPrivate, scope.signal, resolver, pinnedAddress);
      const raw = request.postData?.() ?? null;
      if (raw === null || Buffer.byteLength(raw, 'utf8') > MAX_REQUEST_BODY_BYTES) return false;
      try {
        const parsed = parsePlainJson(raw);
        return evaluateJsonAssertion(parsed, assertion).passed;
      } catch { return false; }
    };
    const existing = requests.find((entry) => {
      if (!entry.path || entry.body === undefined || typeof entry.body === 'string') return false;
      try {
        const url = new URL(`${base.origin}${entry.path}`);
        return matchesPattern(pattern, url) && evaluateJsonAssertion(entry.body, assertion).passed;
      } catch { return false; }
    });
    if (existing) { existing.matched = true; return; }
    if (!page.on) throw new BrowserAssertionError('business', 'Expected browser request was not observed.');
    await new Promise<void>((resolvePromise, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let abortListener: (() => void) | undefined;
      const finish = (error?: Error): void => { if (settled) return; settled = true; page.off?.('request', onRequest as PageEventListener); if (timer) clearTimeout(timer); if (abortListener) scope.signal.removeEventListener('abort', abortListener); error ? reject(error) : resolvePromise(); };
      const onRequest = async (request: RequestLike): Promise<void> => {
        let matched = false;
        try { matched = await check(request); } catch { matched = false; }
        if (matched) {
          if (requests.length < this.maxRequests) {
            const evidence = requestEvidence(request, base, allowPrivate);
            if (evidence) { evidence.matched = true; requests.push(evidence); }
          }
          finish();
        }
      };
      page.on?.('request', onRequest as PageEventListener);
      timer = setTimeout(() => finish(new BrowserAssertionError('business', 'Expected browser request was not observed.')), remainingMs(scope.deadline));
      abortListener = (): void => finish(new BrowserEnvironmentError());
      scope.signal.addEventListener('abort', abortListener, { once: true });
    });
  }
}

class BrowserAssertionError extends Error {
  constructor(readonly category: 'business' | 'test', message: string) { super(message); }
}
class BrowserEnvironmentError extends Error {}

interface DeadlineScope { signal: AbortSignal; deadline: number; dispose(): void; }
function createDeadline(timeoutMs: number, external?: AbortSignal): DeadlineScope {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error('Browser timeout is invalid.');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Browser action timed out.')), timeoutMs);
  const onAbort = (): void => controller.abort(external?.reason);
  if (external) {
    if (external.aborted) controller.abort(external.reason);
    else external.addEventListener('abort', onAbort, { once: true });
  }
  return { signal: controller.signal, deadline: Date.now() + timeoutMs, dispose: () => { clearTimeout(timer); external?.removeEventListener('abort', onAbort); } };
}
function remainingMs(deadline: number): number { return Math.max(1, deadline - Date.now()); }
async function raceAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw new BrowserEnvironmentError();
  return new Promise<T>((resolvePromise, reject) => {
    const onAbort = (): void => { signal.removeEventListener('abort', onAbort); reject(new BrowserEnvironmentError()); };
    signal.addEventListener('abort', onAbort, { once: true });
    operation.then((value) => { signal.removeEventListener('abort', onAbort); resolvePromise(value); }, (error: unknown) => { signal.removeEventListener('abort', onAbort); reject(error); });
  });
}
function raceAbortOwned<T>(operation: Promise<T>, signal: AbortSignal, dispose: (value: T) => Promise<void>): Promise<T> {
  if (signal.aborted) {
    void operation.then((value) => dispose(value).catch(() => undefined), () => undefined);
    return Promise.reject(new BrowserEnvironmentError());
  }
  return new Promise<T>((resolvePromise, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      reject(new BrowserEnvironmentError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    operation.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        if (settled) { void dispose(value).catch(() => undefined); return; }
        settled = true;
        resolvePromise(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        if (settled) return;
        settled = true;
        reject(error);
      },
    );
  });
}
function throwIfAborted(signal: AbortSignal): void { if (signal.aborted) throw new BrowserEnvironmentError(); }
function assertBrowserProvider(value: BrowserProvider): void { if (!value || typeof value.launch !== 'function') throw new BrowserEnvironmentError(); }
function assertBrowserService(value: BrowserService): void { if (!value || typeof value.start !== 'function') throw new BrowserEnvironmentError(); }
function assertBrowserServiceHandle(value: unknown): asserts value is Awaited<ReturnType<BrowserService['start']>> {
  if (!value || typeof value !== 'object' || typeof (value as { waitForReady?: unknown }).waitForReady !== 'function' || typeof (value as { stop?: unknown }).stop !== 'function') throw new BrowserEnvironmentError();
}
function providerFromUnknown(value: unknown): BrowserProvider { if (!value || typeof value !== 'object' || typeof (value as { launch?: unknown }).launch !== 'function') throw new BrowserEnvironmentError(); return value as BrowserProvider; }
function assertBrowser(value: BrowserLike): void { if (!value || typeof value.newContext !== 'function' || typeof value.close !== 'function') throw new BrowserEnvironmentError(); }
function assertBrowserContext(value: BrowserContextLike): void { if (!value || typeof value.newPage !== 'function' || typeof value.route !== 'function' || typeof value.routeWebSocket !== 'function' || typeof value.close !== 'function' || !value.tracing || typeof value.tracing.start !== 'function' || typeof value.tracing.stop !== 'function') throw new BrowserEnvironmentError(); }
function assertPage(value: PageLike): void { if (!value || typeof value.goto !== 'function' || typeof value.locator !== 'function' || typeof value.screenshot !== 'function' || typeof value.close !== 'function') throw new BrowserEnvironmentError(); }

function parseBaseUrl(value: string): URL { if (!ABSOLUTE_URL.test(value)) throw new Error('Invalid URL.'); const url = new URL(value); if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid URL.'); return url; }
function parseAllowedOrigins(origins: readonly string[]): Set<string> { if (!Array.isArray(origins) || origins.length === 0) throw new Error('Allowed browser origins are required.'); return new Set(origins.map((origin) => { const parsed = parseBaseUrl(origin); if (parsed.pathname !== '/' || parsed.search || parsed.hash) throw new Error('Allowed browser origin must not include a path.'); return parsed.origin; })); }
function parseRequestUrl(value: string): URL { return parseBaseUrl(value); }
function resolveRelativePath(value: string, base: URL): URL { if (!value.startsWith('/') || value.startsWith('//') || /[\u0000-\u0020\u007f\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/u.test(value) || value.split('/').includes('..') || /%(?:00|2e|2f|5c)/i.test(value)) throw new BrowserEnvironmentError(); const url = new URL(value, base); if (url.origin !== base.origin) throw new BrowserEnvironmentError(); return url; }
function validateBrowserAction(action: Extract<TestPlanItem['action'], { kind: 'browser' }>, base: URL): void { if (action.steps.length === 0 || action.steps.length > MAX_STEPS || action.routeMocks.length > MAX_ROUTE_MOCKS) throw new BrowserEnvironmentError(); for (const step of action.steps) if (step.op === 'goto') resolveRelativePath(step.path, base); for (const mock of action.routeMocks) { parsePattern(mock.urlPattern, base, new Set([base.origin])); } }

interface Pattern { origin: string; path: string; }
function parsePattern(raw: string, base: URL, allowedOrigins: Set<string>): Pattern { if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_PATTERN || /[\u0000-\u0020\u007f\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/u.test(raw) || /(?:^|\/)\.\.?(?:[/?#]|$)/.test(raw) || /%(?:00|2e|2f|5c)/i.test(raw)) throw new BrowserEnvironmentError(); const parsed = raw.startsWith('/') ? new URL(raw, base) : parseBaseUrl(raw); if (parsed.origin !== base.origin || !allowedOrigins.has(parsed.origin) || parsed.hash) throw new BrowserEnvironmentError(); if (parsed.pathname === '/' || parsed.pathname.replaceAll('*', '').split('/').filter(Boolean).length === 0) throw new BrowserEnvironmentError(); return { origin: parsed.origin, path: `${parsed.pathname}${parsed.search}` }; }
function matchesPattern(pattern: Pattern, url: URL): boolean { if (url.origin !== pattern.origin) return false; const value = `${url.pathname}${url.search}`; const escaped = pattern.path.split('*').map(escapeRegex).join('.*'); return new RegExp(`^${escaped}$`).test(value); }
function escapeRegex(value: string): string { return value.replace(/[\\^$+?.()|[\]{}]/g, '\\$&'); }
function validateHeaders(headers: Record<string, string> | undefined): void { if (!headers) return; if (Object.keys(headers).length > MAX_ROUTE_HEADERS) throw new BrowserEnvironmentError(); for (const [name, value] of Object.entries(headers)) if (!HEADER_NAME.test(name) || value.length > MAX_ROUTE_HEADER_VALUE || /[\u0000\r\n]/.test(value)) throw new BrowserEnvironmentError(); }
function assertNetworkAddress(hostname: string, allowPrivate: boolean): void { if (!isHostAllowed(hostname, allowPrivate)) throw new BrowserEnvironmentError(); }
function stripIpv6Brackets(hostname: string): string { return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname; }
function normalizeAddress(address: string): string { return stripIpv6Brackets(address).toLowerCase(); }
function createHostResolverRules(hostname: string, address: string): string | undefined {
  const host = stripIpv6Brackets(hostname).toLowerCase();
  if (isIP(host) !== 0) return undefined;
  const labels = host.split('.');
  if (host.length === 0 || host.length > 253 || labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))) throw new BrowserEnvironmentError();
  const target = normalizeAddress(address);
  const family = isIP(target);
  if (family !== 4 && family !== 6) throw new BrowserEnvironmentError();
  return `MAP ${host} ${family === 6 ? `[${target}]` : target}`;
}
function isHostAllowed(hostname: string, allowPrivate: boolean): boolean { if (hostname === 'localhost' || hostname.endsWith('.localhost')) return allowPrivate; const address = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname; if (!address.includes(':') && !/^(?:\d{1,3}\.){3}\d{1,3}$/.test(address)) return true; return isAllowedNetworkAddress(address, { allowPrivate }); }
function requestEvidence(request: RequestLike, base: URL, allowPrivate: boolean): RequestEvidence | undefined { try { const url = parseRequestUrl(request.url()); if (url.origin !== base.origin || !isHostAllowed(url.hostname, allowPrivate)) return undefined; const raw = request.postData?.() ?? undefined; const body = raw !== undefined && Buffer.byteLength(raw, 'utf8') <= MAX_REQUEST_BODY_BYTES ? safeJsonOrText(raw) : '[REDACTED]'; return { method: request.method().toUpperCase(), url: `${url.origin}${url.pathname}`, path: url.pathname, ...(body !== undefined ? { body } : {}) }; } catch { return undefined; } }
function isConsoleLike(value: RequestLike | ConsoleLike | PageErrorLike): value is ConsoleLike { return typeof (value as ConsoleLike).type === 'function' && typeof (value as ConsoleLike).text === 'function'; }
function isPageErrorLike(value: RequestLike | ConsoleLike | PageErrorLike): value is PageErrorLike { return typeof (value as PageErrorLike).message === 'string'; }
function boundConsoleText(value: string): string { return Buffer.byteLength(value, 'utf8') <= 16_384 ? value : Buffer.from(value, 'utf8').subarray(0, 16_384).toString('utf8'); }
function settleCleanup(operation: Promise<void>, timeoutMs: number): Promise<void> { return new Promise((resolvePromise) => { let settled = false; const finish = (): void => { if (settled) return; settled = true; clearTimeout(timer); resolvePromise(); }; const timer = setTimeout(finish, Math.max(1, timeoutMs)); operation.then(finish, finish); }); }
function settleValue<T>(operation: Promise<T>, timeoutMs: number): Promise<T | undefined> { return new Promise((resolvePromise) => { let settled = false; const finish = (value?: T): void => { if (settled) return; settled = true; clearTimeout(timer); resolvePromise(value); }; const timer = setTimeout(() => finish(), Math.max(1, timeoutMs)); operation.then((value) => finish(value), () => finish()); }); }
function boundedCleanupMs(deadline: number): number { return Math.min(5_000, remainingMs(deadline)); }
function safeJsonOrText(raw: string): JsonValue | string { try { return parsePlainJson(raw); } catch { return '[REDACTED]'; } }
function wantsEvidence(item: TestPlanItem, kind: string): boolean { return item.evidence.some((entry) => (typeof entry === 'string' ? entry : entry.kind) === kind); }

async function safeArtifactPath(root: string, id: string, file: string): Promise<string> { const rootPath = resolve(root); try { if ((await lstat(rootPath)).isSymbolicLink()) throw new Error('Evidence root is a symlink.'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; } await mkdir(rootPath, { recursive: true }); const rootReal = await realpath(rootPath); const dir = resolve(rootReal, 'browser', id.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 96)); if (!isInside(rootReal, dir)) throw new Error('Evidence path escaped root.'); await mkdir(dir, { recursive: true }); const realDir = await realpath(dir); if (!isInside(rootReal, realDir)) throw new Error('Evidence directory escaped root.'); const target = resolve(realDir, file); if (!isInside(rootReal, target)) throw new Error('Evidence file escaped root.'); try { await lstat(target); throw new Error('Evidence target already exists.'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; } return target; }
function isInside(root: string, candidate: string): boolean { const rel = relative(root, candidate); return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !resolve(candidate).startsWith(`${resolve(root)}${sep}..`)); }
async function isBoundedEvidenceFile(file: string, root: string): Promise<boolean> { try { const realRoot = await realpath(resolve(root)); const realFile = await realpath(file); if (!isInside(realRoot, realFile)) return false; const stat = await lstat(realFile); return stat.isFile() && stat.size <= MAX_EVIDENCE_FILE_BYTES; } catch { return false; } }
async function removeEvidenceFile(file: string, root: string): Promise<void> { try { const realRoot = await realpath(resolve(root)); const realFile = await realpath(file); if (!isInside(realRoot, realFile)) return; if (!(await lstat(realFile)).isFile()) return; await unlink(realFile); } catch { /* bounded evidence cleanup is best effort */ } }

function baseResult(item: TestPlanItem): Pick<ActionResult, 'id' | 'title' | 'risk'> { return { id: item.id, title: item.title, risk: item.risk.level }; }
function failure(item: TestPlanItem, status: ActionResult['status'], category: NonNullable<ActionResult['category']>, reason: string): ActionResult { return { ...baseResult(item), status, category, reason, evidence: {} }; }
function normalized(result: ActionResult, context: ExecutionContext): ActionResult { return normalizeActionResult(result, context.diagnosticEnv) as ActionResult; }
