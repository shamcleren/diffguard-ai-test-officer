import assert from 'node:assert/strict';
import { access, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestPlanItem } from '../planners/testPlan.js';
import type { WorkspaceHandle } from '../workspace/workspaceManager.js';
import { BrowserActionRunner, type BrowserLike, type BrowserProvider, type RouteLike, type WebSocketRouteLike } from './browserActionRunner.js';

test('browser runner executes ordered locator steps, captures request evidence, and closes owned resources', async () => {
  const fake = new FakeBrowser();
  const root = `/tmp/diffguard-browser-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  await mkdir(root, { recursive: true });
  const runner = new BrowserActionRunner({ resolve: async () => [{ address: '93.184.216.34' }] });
  const item = browserItem({
    evidence: ['browser-request', 'browser-screenshot', 'browser-trace'],
    steps: [
      { op: 'goto', path: '/' },
      { op: 'fill', locator: { by: 'placeholder', value: 'Query' }, value: 'hello' },
      { op: 'click', locator: { by: 'role', value: 'button', name: 'Search' } },
      { op: 'assertVisible', locator: { by: 'testId', value: 'result' } },
      { op: 'assertText', locator: { by: 'text', value: 'Result' }, value: 'Result' },
      { op: 'assertRequestJson', urlPattern: 'http://example.test/api/search', path: '/q', equals: 'hello' },
    ],
  });
  const result = await runner.run(item, context(root, undefined, fake.provider));
  assert.equal(result.status, 'passed');
  assert.equal(result.category, undefined);
  assert.equal(fake.browser.closed, true);
  assert.equal(fake.context.closed, true);
  assert.equal(fake.page.closed, true);
  assert.equal(fake.context.tracing.started, true);
  assert.equal(fake.context.tracing.stopped, true);
  assert.deepEqual(fake.context.webSocketRoutes, ['**/*']);
  assert.deepEqual(fake.page.calls.map((call) => call[0]), ['goto', 'fill', 'click', 'visible', 'text']);
  assert.ok(result.evidence.requests?.some((entry) => entry.matched));
  assert.ok(result.evidence.files?.some((entry) => entry.kind === 'screenshot'));
  assert.ok(result.evidence.files?.some((entry) => entry.kind === 'trace'));
});

test('browser runner rejects cross-origin navigation and never starts a page action', async () => {
  const fake = new FakeBrowser();
  const root = `/tmp/diffguard-browser-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  await mkdir(root, { recursive: true });
  const result = await new BrowserActionRunner({ provider: fake.provider, resolve: async () => [{ address: '93.184.216.34' }] }).run(browserItem({
    steps: [{ op: 'goto', path: 'https://evil.test/' }],
  }), context(root));
  assert.equal(result.status, 'not_run');
  assert.equal(result.category, 'environment');
  assert.equal(fake.page.calls.length, 0);
  assert.equal(fake.browser.closed, false);
});

test('browser runner blocks route mocks outside the allowed origin', async () => {
  const fake = new FakeBrowser();
  const root = `/tmp/diffguard-browser-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  await mkdir(root, { recursive: true });
  const result = await new BrowserActionRunner({ provider: fake.provider, resolve: async () => [{ address: '93.184.216.34' }] }).run(browserItem({
    routeMocks: [{ urlPattern: 'https://evil.test/api', status: 200, body: { ok: true } }],
  }), context(root));
  assert.equal(result.status, 'not_run');
  assert.equal(result.category, 'environment');
  assert.equal(fake.context.routes.length, 0);
});

test('browser runner denies private and cross-origin WebSockets through the context route', async () => {
  const fake = new FakeBrowser();
  const root = `/tmp/diffguard-browser-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  await mkdir(root, { recursive: true });
  const result = await new BrowserActionRunner({ provider: fake.provider, resolve: async () => [{ address: '93.184.216.34' }] }).run(browserItem({}), context(root));
  assert.equal(result.status, 'passed');
  assert.equal(await fake.context.triggerWebSocket('ws://127.0.0.1/private'), true);
  assert.equal(await fake.context.triggerWebSocket('wss://evil.test/socket'), true);
});

test('browser runner fails closed when WebSocket routing is unavailable', async () => {
  const fake = new FakeBrowser();
  const root = `/tmp/diffguard-browser-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  await mkdir(root, { recursive: true });
  const browserWithoutWebSockets = {
    ...fake.browser,
    newContext: async (options: { baseURL: string; serviceWorkers: 'block'; recordVideo?: { dir: string } }) => {
      const contextWithoutWebSockets = {
        newPage: fake.context.newPage.bind(fake.context),
        route: fake.context.route.bind(fake.context),
        close: fake.context.close.bind(fake.context),
        tracing: fake.context.tracing,
      };
      if (options.recordVideo) fake.context.enableVideo(options.recordVideo.dir, (path) => { fake.videoPath = path; });
      return contextWithoutWebSockets;
    },
  };
  const providerWithoutWebSockets = { launch: async () => browserWithoutWebSockets as unknown as BrowserLike } as unknown as BrowserProvider;
  const result = await new BrowserActionRunner({ provider: providerWithoutWebSockets, resolve: async () => [{ address: '93.184.216.34' }] }).run(browserItem({}), context(root));
  assert.equal(result.status, 'not_run');
  assert.equal(result.category, 'environment');
});

test('browser runner re-resolves every navigation and fails closed on DNS rebinding to private space', async () => {
  const fake = new FakeBrowser();
  let resolutions = 0;
  const runner = new BrowserActionRunner({
    provider: fake.provider,
    resolve: async () => {
      resolutions += 1;
      return [{ address: resolutions <= 2 ? '93.184.216.34' : '127.0.0.1' }];
    },
  });
  const root = `/tmp/diffguard-browser-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  await mkdir(root, { recursive: true });
  const result = await runner.run(browserItem({ steps: [{ op: 'goto', path: '/' }, { op: 'goto', path: '/next' }] }), context(root));
  assert.equal(result.status, 'not_run');
  assert.equal(result.category, 'environment');
  assert.equal(resolutions, 3);
  assert.deepEqual(fake.page.calls.map((call) => call[0]), ['goto']);
});

test('browser runner strips IPv6 brackets before calling an injected resolver', async () => {
  const fake = new FakeBrowser();
  const hostnames: string[] = [];
  const root = `/tmp/diffguard-browser-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  await mkdir(root, { recursive: true });
  const result = await new BrowserActionRunner({
    provider: fake.provider,
    resolve: async (hostname) => { hostnames.push(hostname); return [{ address: '2001:4860:4860::8888' }]; },
  }).run(browserItem({ baseUrl: 'http://[2001:4860:4860::8888]', steps: [{ op: 'goto', path: '/' }] }), {
    ...context(root), allowedOrigins: ['http://[2001:4860:4860::8888]'], networkPolicy: { allowPrivate: true },
  });
  assert.equal(result.status, 'passed');
  assert.deepEqual(hostnames, ['2001:4860:4860::8888', '2001:4860:4860::8888']);
});

test('browser runner abort closes page, context, and browser and does not write late evidence', async () => {
  const fake = new FakeBrowser({ blockGoto: true });
  const root = `/tmp/diffguard-browser-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  await mkdir(root, { recursive: true });
  const controller = new AbortController();
  const running = new BrowserActionRunner({ provider: fake.provider, resolve: async () => [{ address: '93.184.216.34' }] }).run(browserItem({
    timeoutMs: 5_000,
    steps: [{ op: 'goto', path: '/' }],
  }), context(root, controller.signal));
  for (let attempt = 0; attempt < 1_000 && !fake.page.created; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 1));
  assert.equal(fake.page.created, true);
  controller.abort();
  const result = await running;
  assert.equal(result.status, 'not_run');
  assert.equal(result.category, 'environment');
  assert.equal(fake.page.closed, true);
  assert.equal(fake.context.closed, true);
  assert.equal(fake.browser.closed, true);
});

test('browser runner pins the first allowed IPv4 address in Chromium launch options', async () => {
  const fake = new FakeBrowser();
  const root = `/tmp/diffguard-browser-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  await mkdir(root, { recursive: true });
  const result = await new BrowserActionRunner({ provider: fake.provider, resolve: async () => [{ address: '93.184.216.34' }] }).run(browserItem({}), context(root));
  assert.equal(result.status, 'passed');
  assert.equal(fake.launchOptions?.pinnedAddress, '93.184.216.34');
  assert.equal(fake.launchOptions?.hostResolverRules, 'MAP example.test 93.184.216.34');
});

test('browser runner formats an IPv6 pinned address safely for Chromium rules', async () => {
  const fake = new FakeBrowser();
  const root = `/tmp/diffguard-browser-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  await mkdir(root, { recursive: true });
  const result = await new BrowserActionRunner({ provider: fake.provider, resolve: async () => [{ address: '2001:4860:4860::8888' }] }).run(browserItem({}), context(root));
  assert.equal(result.status, 'passed');
  assert.equal(fake.launchOptions?.pinnedAddress, '2001:4860:4860::8888');
  assert.equal(fake.launchOptions?.hostResolverRules, 'MAP example.test [2001:4860:4860::8888]');
});

test('browser runner fails closed when a later DNS answer loses the pinned address', async () => {
  const fake = new FakeBrowser();
  let calls = 0;
  const root = `/tmp/diffguard-browser-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  await mkdir(root, { recursive: true });
  const result = await new BrowserActionRunner({ provider: fake.provider, resolve: async () => [{ address: calls++ === 0 ? '93.184.216.34' : '93.184.216.35' }] }).run(browserItem({}), context(root));
  assert.equal(result.status, 'not_run');
  assert.equal(result.category, 'environment');
  assert.equal(fake.launchOptions?.pinnedAddress, '93.184.216.34');
  assert.deepEqual(fake.page.calls.map((call) => call[0]), []);
});

test('browser runner fails closed for start commands without a bounded service lifecycle seam', async () => {
  const fake = new FakeBrowser();
  const root = `/tmp/diffguard-browser-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  await mkdir(root, { recursive: true });
  const result = await new BrowserActionRunner({ provider: fake.provider, resolve: async () => [{ address: '93.184.216.34' }] }).run(browserItem({
    start: { bin: 'npm', args: ['run', 'dev'], cwd: '.', envKeys: [] },
  }), context(root));
  assert.equal(result.status, 'not_run');
  assert.equal(result.category, 'environment');
  assert.equal(fake.browser.closed, false);
});

test('browser runner records bounded video only after a failed action and deletes it on pass', async () => {
  const failed = new FakeBrowser({ video: true });
  const failedRoot = `/tmp/diffguard-browser-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  await mkdir(failedRoot, { recursive: true });
  const failedResult = await new BrowserActionRunner({ provider: failed.provider, resolve: async () => [{ address: '93.184.216.34' }] }).run(browserItem({
    evidence: ['browser-screenshot'], steps: [{ op: 'assertText', locator: { by: 'text', value: 'Result' }, value: 'wrong' }],
  }), context(failedRoot));
  assert.equal(failedResult.status, 'failed');
  assert.ok(failedResult.evidence.files?.some((entry) => entry.kind === 'video'));
  assert.ok(failed.videoPath);
  await access(failed.videoPath as string);

  const passed = new FakeBrowser({ video: true });
  const passedRoot = `/tmp/diffguard-browser-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  await mkdir(passedRoot, { recursive: true });
  const passedResult = await new BrowserActionRunner({ provider: passed.provider, resolve: async () => [{ address: '93.184.216.34' }] }).run(browserItem({}), context(passedRoot));
  assert.equal(passedResult.status, 'passed');
  assert.ok(passed.videoPath);
  await assert.rejects(access(passed.videoPath as string));
  assert.equal(Boolean(passedResult.evidence.files?.some((entry) => entry.kind === 'video')), false);
});

test('browser runner bounds and redacts console and pageerror evidence', async () => {
  const fake = new FakeBrowser();
  const root = `/tmp/diffguard-browser-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  await mkdir(root, { recursive: true });
  const result = await new BrowserActionRunner({ provider: fake.provider, resolve: async () => [{ address: '93.184.216.34' }] }).run(browserItem({}), context(root));
  assert.equal(result.status, 'passed');
  const consoleEvidence = result.evidence.console ?? [];
  assert.equal(consoleEvidence.length, 2);
  assert.ok(consoleEvidence.some((entry) => entry.text.includes('[REDACTED]')));
  assert.ok(consoleEvidence.every((entry) => entry.text.length <= 16_384));
});

test('browser runner starts and stops a bounded service lifecycle through the explicit seam', async () => {
  const fake = new FakeBrowser();
  const calls: string[] = [];
  const root = `/tmp/diffguard-browser-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  await mkdir(root, { recursive: true });
  const result = await new BrowserActionRunner({ provider: fake.provider, resolve: async () => [{ address: '93.184.216.34' }] }).run(browserItem({
    start: { bin: 'node', args: ['server.js'], cwd: '.', envKeys: [] },
  }), {
    ...context(root), browserService: {
      start: async (_command, options) => {
        calls.push(`start:${options.baseUrl}`);
        return { waitForReady: async () => { calls.push('ready'); }, stop: async () => { calls.push('stop'); } };
      },
    },
  });
  assert.equal(result.status, 'passed');
  assert.deepEqual(calls, ['start:http://example.test', 'ready', 'stop']);
});

test('browser runner closes page, context, then browser so video finalizes safely', async () => {
  const fake = new FakeBrowser();
  const root = `/tmp/diffguard-browser-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  await mkdir(root, { recursive: true });
  const result = await new BrowserActionRunner({ provider: fake.provider, resolve: async () => [{ address: '93.184.216.34' }] }).run(browserItem({}), context(root));
  assert.equal(result.status, 'passed');
  assert.deepEqual(fake.lifecycle, ['page', 'context', 'browser']);
});

test('browser runner contains a synchronous service stop failure', async () => {
  const fake = new FakeBrowser();
  const root = `/tmp/diffguard-browser-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  await mkdir(root, { recursive: true });
  const result = await new BrowserActionRunner({ provider: fake.provider, resolve: async () => [{ address: '93.184.216.34' }] }).run(browserItem({
    start: { bin: 'node', args: ['server.js'], cwd: '.', envKeys: [] },
  }), {
    ...context(root), browserService: {
      start: async () => ({ waitForReady: async () => undefined, stop: () => { throw new Error('stop failed'); } }),
    },
  });
  assert.equal(result.status, 'passed');
});

test('browser runner bounds hanging trace shutdown', async () => {
  const fake = new FakeBrowser({ hangTrace: true });
  const root = `/tmp/diffguard-browser-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  await mkdir(root, { recursive: true });
  const started = Date.now();
  const result = await new BrowserActionRunner({ provider: fake.provider, resolve: async () => [{ address: '93.184.216.34' }] }).run(browserItem({ timeoutMs: 50, evidence: ['browser-trace'] }), context(root));
  assert.equal(result.status, 'passed');
  assert.ok(Date.now() - started < 500);
});

test('browser runner bounds hanging video finalization', async () => {
  const fake = new FakeBrowser({ hangVideo: true });
  const root = `/tmp/diffguard-browser-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  await mkdir(root, { recursive: true });
  const started = Date.now();
  const result = await new BrowserActionRunner({ provider: fake.provider, resolve: async () => [{ address: '93.184.216.34' }] }).run(browserItem({ timeoutMs: 50, steps: [{ op: 'assertText', locator: { by: 'text', value: 'Result' }, value: 'wrong' }] }), context(root));
  assert.equal(result.status, 'failed');
  assert.ok(Date.now() - started < 500);
});

test('browser runner bounds a hanging failure screenshot', async () => {
  const fake = new FakeBrowser({ hangScreenshot: true });
  const root = `/tmp/diffguard-browser-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  await mkdir(root, { recursive: true });
  const started = Date.now();
  const result = await new BrowserActionRunner({ provider: fake.provider, resolve: async () => [{ address: '93.184.216.34' }] }).run(browserItem({ timeoutMs: 50, steps: [{ op: 'assertText', locator: { by: 'text', value: 'Result' }, value: 'wrong' }] }), context(root));
  assert.equal(result.status, 'failed');
  assert.ok(Date.now() - started < 500);
});

function browserItem(overrides: Partial<Extract<TestPlanItem['action'], { kind: 'browser' }>> & { timeoutMs?: number; evidence?: TestPlanItem['evidence'] } = {}): TestPlanItem {
  const { timeoutMs, evidence, ...action } = overrides;
  return {
    id: 'BROWSER-001', title: 'browser', comparison: 'head-only', risk: { level: 'medium', reason: 'test' },
    source: 'test', oracle: 'browser', evidence: evidence ?? [], timeoutMs: timeoutMs ?? 1_000,
    action: {
      kind: 'browser', baseUrl: 'http://example.test', routeMocks: [], steps: [{ op: 'goto', path: '/' }], ...action,
    },
  } as TestPlanItem;
}

function context(evidenceRoot: string, signal?: AbortSignal, browser?: BrowserProvider) {
  return {
    workspace: fakeWorkspace(evidenceRoot), evidenceRoot, allowedOrigins: ['http://example.test'],
    networkPolicy: { allowPrivate: false }, ...(signal ? { signal } : {}), ...(browser ? { browser } : {}),
  };
}

function fakeWorkspace(generatedDir: string): WorkspaceHandle {
  return {
    rootDir: generatedDir, repoDir: generatedDir, headDir: generatedDir, generatedDir,
    revisions: Object.freeze({}), source: { type: 'file', repoRoot: generatedDir }, resolveGenerated: () => join(generatedDir, 'x'),
    preflightGenerated: async () => join(generatedDir, 'x'), removeGenerated: async () => undefined,
    markExecutionStarted: () => undefined, writeGenerated: async () => join(generatedDir, 'x'), cleanup: async () => undefined,
  };
}

class FakeBrowser {
  readonly lifecycle: string[] = [];
  readonly page = new FakePage(this.lifecycle);
  readonly context = new FakeContext(this.page, this.lifecycle);
  videoPath?: string;
  launchOptions?: { headless: true; hostResolverRules?: string; pinnedAddress?: string };
  readonly browser = { closed: false, newContext: async (options: { baseURL: string; serviceWorkers: 'block'; recordVideo?: { dir: string } }) => { if (options.recordVideo) this.context.enableVideo(options.recordVideo.dir, (path) => { this.videoPath = path; }); return this.context; }, close: async () => { this.lifecycle.push('browser'); this.browser.closed = true; } };
  readonly provider: BrowserProvider = { launch: async (options) => { this.launchOptions = options; return this.browser; } };

  constructor(options: { blockGoto?: boolean; video?: boolean; hangTrace?: boolean; hangVideo?: boolean; hangScreenshot?: boolean } = {}) {
    this.page.blockGoto = options.blockGoto ?? false;
    this.page.emitConsole = true;
    this.page.hangScreenshot = Boolean(options.hangScreenshot);
    this.context.tracing.hangStop = Boolean(options.hangTrace);
    this.context.hangVideo = Boolean(options.hangVideo);
    void options.video;
  }
}

class FakeTracing {
  started = false;
  stopped = false;
  hangStop = false;
  async start(): Promise<void> { this.started = true; }
  async stop(options: { path?: string } = {}): Promise<void> {
    if (this.hangStop) await new Promise<void>(() => undefined);
    this.stopped = true;
    if (options.path) await writeFile(options.path, 'trace');
  }
}

class FakeContext {
  readonly tracing = new FakeTracing();
  readonly routes: string[] = [];
  readonly webSocketRoutes: string[] = [];
  private webSocketHandler?: (route: WebSocketRouteLike) => void | Promise<void>;
  closed = false;
  hangVideo = false;
  private videoPath?: string;
  constructor(readonly page: FakePage, private readonly lifecycle: string[] = []) {}
  enableVideo(dir: string, setPath: (path: string) => void): void { this.videoPath = join(dir, 'fake-video.webm'); this.page.videoHandle = { path: async () => { if (this.hangVideo) await new Promise<void>(() => undefined); await writeFile(this.videoPath as string, 'video'); setPath(this.videoPath as string); return this.videoPath as string; } }; }
  async newPage(): Promise<FakePage> { this.page.created = true; return this.page; }
  async route(pattern: string, handler: (route: RouteLike) => Promise<void>): Promise<void> {
    this.routes.push(pattern);
    void handler;
  }
  async routeWebSocket(pattern: string, handler: (route: WebSocketRouteLike) => void | Promise<void>): Promise<void> {
    this.webSocketRoutes.push(pattern);
    this.webSocketHandler = handler;
  }
  async triggerWebSocket(_url: string): Promise<boolean> {
    let closed = false;
    await this.webSocketHandler?.({ close: async () => { closed = true; } });
    return closed;
  }
  async close(): Promise<void> { this.lifecycle.push('context'); this.closed = true; }
}

class FakePage {
  blockGoto = false;
  closed = false;
  created = false;
  hangScreenshot = false;
  calls: Array<[string, ...unknown[]]> = [];
  videoHandle?: { path(): Promise<string> };
  emitConsole = false;
  private readonly listeners = new Map<string, Set<(value: unknown) => void>>();
  constructor(private readonly lifecycle: string[] = []) {}
  async goto(url: string): Promise<void> {
    if (this.blockGoto) await new Promise<void>(() => undefined);
    this.calls.push(['goto', url]);
    if (this.emitConsole) {
      this.emit('console', { type: () => 'log', text: () => 'token=console-secret' });
      this.emit('pageerror', { message: 'page failed password=page-secret' });
    }
  }
  locator(selector: string, _options?: Record<string, unknown>): FakeLocator {
    return new FakeLocator(this, 'css', selector);
  }
  on(event: string, listener: (value: unknown) => void): void {
    const listeners = this.listeners.get(event) ?? new Set();
    listeners.add(listener); this.listeners.set(event, listeners);
  }
  off(event: string, listener: (value: unknown) => void): void { this.listeners.get(event)?.delete(listener); }
  emit(event: string, value: unknown): void { for (const listener of this.listeners.get(event) ?? []) listener(value); }
  async screenshot(options: { path?: string }): Promise<void> { if (this.hangScreenshot) await new Promise<void>(() => undefined); if (options.path) await writeFile(options.path, 'png'); }
  video(): { path(): Promise<string> } | undefined { return this.videoHandle; }
  async close(): Promise<void> { this.lifecycle.push('page'); this.closed = true; }
}

class FakeLocator {
  constructor(private readonly page: FakePage, private readonly kind: string, private readonly value: string) {}
  async click(): Promise<void> {
    this.page.calls.push(['click', this.kind, this.value]);
    this.page.emit('request', { url: () => 'http://example.test/api/search', method: () => 'POST', postData: () => JSON.stringify({ q: 'hello' }) });
  }
  async fill(value: string): Promise<void> { this.page.calls.push(['fill', this.kind, this.value, value]); }
  async isVisible(): Promise<boolean> { this.page.calls.push(['visible', this.kind, this.value]); return true; }
  async isHidden(): Promise<boolean> { this.page.calls.push(['hidden', this.kind, this.value]); return true; }
  async textContent(): Promise<string> { this.page.calls.push(['text', this.kind, this.value]); return 'Result'; }
}
