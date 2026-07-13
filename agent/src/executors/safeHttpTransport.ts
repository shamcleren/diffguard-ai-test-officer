import { lookup as dnsLookup } from 'node:dns/promises';
import type { LookupFunction } from 'node:net';
import ipaddr from 'ipaddr.js';
import { Agent, request as undiciRequest, type Dispatcher } from 'undici';

const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024;
const DEFAULT_MAX_REDIRECTS = 5;
const SAFE_METHOD = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/;

export interface NetworkPolicy {
  allowPrivate: boolean;
}

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export type DnsResolver = (hostname: string) => Promise<ResolvedAddress[]>;

export interface SafeHttpRequest {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: string;
  allowedOrigins: readonly string[];
  networkPolicy: NetworkPolicy;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface SafeHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
  url: string;
  redirects: number;
  durationMs: number;
}

export interface SafeHttpTransport {
  request(request: SafeHttpRequest): Promise<SafeHttpResponse>;
  close(): Promise<void>;
}

export interface UndiciSafeHttpTransportOptions {
  resolve?: DnsResolver;
  maxResponseBytes?: number;
  maxRedirects?: number;
}

export class UndiciSafeHttpTransport implements SafeHttpTransport {
  private readonly resolveHost: DnsResolver;
  private readonly maxResponseBytes: number;
  private readonly maxRedirects: number;
  private readonly agents = new Set<Agent>();
  private readonly activeControllers = new Set<AbortController>();
  private readonly activeOperations = new Set<Promise<void>>();
  private closed = false;
  private closePromise?: Promise<void>;

  constructor(options: UndiciSafeHttpTransportOptions = {}) {
    this.resolveHost = options.resolve ?? resolveAll;
    this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    this.maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
    if (!Number.isSafeInteger(this.maxResponseBytes) || this.maxResponseBytes <= 0) {
      throw new Error('HTTP response byte limit must be a positive safe integer.');
    }
    if (!Number.isSafeInteger(this.maxRedirects) || this.maxRedirects < 0 || this.maxRedirects > 5) {
      throw new Error('HTTP redirect limit must be a safe integer from 0 to 5.');
    }
  }

  async request(input: SafeHttpRequest): Promise<SafeHttpResponse> {
    if (this.closed) throw new Error('HTTP transport is closed.');
    validateRequest(input);
    const internalController = new AbortController();
    this.activeControllers.add(internalController);
    const abort = createAbortScope(input.timeoutMs, [input.signal, internalController.signal]);
    const operation = this.requestWithSignal(input, abort.signal);
    let tracked: Promise<void>;
    tracked = operation.then(() => undefined, () => undefined).finally(() => {
      this.activeControllers.delete(internalController);
      this.activeOperations.delete(tracked);
    });
    this.activeOperations.add(tracked);
    try {
      return await settleWithAbort(operation, abort.signal);
    } finally {
      abort.dispose();
      await tracked;
    }
  }

  private async requestWithSignal(input: SafeHttpRequest, signal: AbortSignal): Promise<SafeHttpResponse> {
    const allowedOrigins = normalizeAllowedOrigins(input.allowedOrigins);
    const startedAt = Date.now();
    const deadline = startedAt + input.timeoutMs;
    let currentUrl = parseRequestUrl(input.url);
    let method = input.method.toUpperCase();
    let headers = { ...(input.headers ?? {}) };
    let body = input.body;
    let redirects = 0;

    while (true) {
      this.assertActive(signal);
      assertAllowedOrigin(currentUrl, allowedOrigins);
      const addresses = await settleWithAbort(this.resolveHost(currentUrl.hostname), signal);
      this.assertActive(signal);
      if (addresses.length === 0) throw new Error('HTTP hostname did not resolve to an address.');
      if (addresses.some((entry) => !isAllowedNetworkAddress(entry.address, input.networkPolicy))) {
        throw new Error('HTTP destination is denied by network policy.');
      }
      const pinned = addresses[0] as ResolvedAddress;
      this.assertActive(signal);
      const agent = createPinnedAgent(pinned);
      this.agents.add(agent);
      try {
        const remainingMs = Math.max(1, deadline - Date.now());
        const response = await undiciRequest(currentUrl, {
          method: method as Dispatcher.HttpMethod,
          headers,
          ...(body !== undefined && method !== 'GET' && method !== 'HEAD' ? { body } : {}),
          dispatcher: agent,
          signal,
          headersTimeout: remainingMs,
          bodyTimeout: remainingMs,
        });
        this.assertActive(signal);
        const responseHeaders = normalizeResponseHeaders(response.headers);
        if (isRedirect(response.statusCode)) {
          const location = responseHeaders.location;
          await response.body.dump({ limit: this.maxResponseBytes });
          this.assertActive(signal);
          if (!location) throw new Error('HTTP redirect response is missing a Location header.');
          if (redirects >= this.maxRedirects) throw new Error('HTTP redirect limit exceeded.');
          const nextUrl = parseRequestUrl(new URL(location, currentUrl).toString());
          assertAllowedOrigin(nextUrl, allowedOrigins);
          const willSwitchToGet = response.statusCode === 303
            || ((response.statusCode === 301 || response.statusCode === 302) && method === 'POST');
          if (nextUrl.origin !== currentUrl.origin) {
            const preservesBody = body !== undefined && !willSwitchToGet && method !== 'GET' && method !== 'HEAD';
            headers = retainCrossOriginHeaders(headers, preservesBody);
          }
          redirects += 1;
          if (willSwitchToGet) {
            method = 'GET';
            body = undefined;
            headers = stripEntityHeaders(headers);
          }
          currentUrl = nextUrl;
          continue;
        }
        assertJsonContentType(responseHeaders['content-type'], response.statusCode, method);
        const responseBody = await readBoundedBody(response.body, this.maxResponseBytes);
        this.assertActive(signal);
        return {
          status: response.statusCode,
          headers: responseHeaders,
          body: responseBody,
          url: currentUrl.toString(),
          redirects,
          durationMs: Date.now() - startedAt,
        };
      } finally {
        this.agents.delete(agent);
        await agent.close().catch(() => agent.destroy());
      }
    }
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    const controllers = [...this.activeControllers];
    const operations = [...this.activeOperations];
    this.closePromise = (async () => {
      for (const controller of controllers) controller.abort(new Error('HTTP transport was closed.'));
      await Promise.all([...this.agents].map(async (agent) => {
        await agent.destroy().catch(() => undefined);
      }));
      await Promise.all(operations);
      await Promise.all([...this.agents].map(async (agent) => {
        await agent.destroy().catch(() => undefined);
      }));
    })();
    return this.closePromise;
  }

  private assertActive(signal: AbortSignal): void {
    if (this.closed) throw new Error('HTTP transport is closed.');
    throwIfAborted(signal);
  }
}

export function isAllowedNetworkAddress(address: string, policy: NetworkPolicy): boolean {
  try {
    const parsed = ipaddr.process(address);
    const range = parsed.range();
    if (range === 'unicast') return true;
    return policy.allowPrivate && (range === 'private' || range === 'loopback' || range === 'uniqueLocal');
  } catch {
    return false;
  }
}

async function resolveAll(hostname: string): Promise<ResolvedAddress[]> {
  const results = await dnsLookup(hostname, { all: true, verbatim: true });
  return results.map((entry) => ({ address: entry.address, family: entry.family as 4 | 6 }));
}

function createPinnedAgent(pinned: ResolvedAddress): Agent {
  const lookup: LookupFunction = ((_hostname, options, callback) => {
    if (typeof options === 'object' && options.all) {
      (callback as (error: null, addresses: ResolvedAddress[]) => void)(null, [pinned]);
      return;
    }
    (callback as (error: null, address: string, family: number) => void)(null, pinned.address, pinned.family);
  }) as LookupFunction;
  return new Agent({ connect: { lookup } });
}

function validateRequest(input: SafeHttpRequest): void {
  if (!SAFE_METHOD.test(input.method.toUpperCase())) throw new Error('HTTP method is not allowed.');
  if (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs <= 0) throw new Error('HTTP timeout must be a positive safe integer.');
  if (!Array.isArray(input.allowedOrigins) || input.allowedOrigins.length === 0) throw new Error('HTTP allowed origins are required.');
  for (const [name, value] of Object.entries(input.headers ?? {})) {
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name) || /[\0\r\n]/.test(value)) {
      throw new Error('HTTP request contains an invalid header.');
    }
  }
  if (input.body !== undefined && typeof input.body !== 'string') throw new Error('HTTP request body must be a string.');
}

function parseRequestUrl(value: string): URL {
  if (typeof value !== 'string' || /[\s\uFEFF]/u.test(value)) {
    throw new Error('HTTP request URL contains leading, trailing, or Unicode whitespace.');
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('HTTP request URL is invalid.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('HTTP request URL must use HTTP(S).');
  if (url.username || url.password) throw new Error('HTTP request URL must not contain credentials or userinfo.');
  if (!url.hostname) throw new Error('HTTP request URL requires a hostname.');
  return url;
}

function normalizeAllowedOrigins(origins: readonly string[]): Set<string> {
  const result = new Set<string>();
  for (const originText of origins) {
    const url = parseRequestUrl(originText);
    if (url.pathname !== '/' || url.search || url.hash) throw new Error('HTTP allowed origin must not include a path, query, or fragment.');
    result.add(url.origin);
  }
  return result;
}

function assertAllowedOrigin(url: URL, allowedOrigins: Set<string>): void {
  if (!allowedOrigins.has(url.origin)) throw new Error('HTTP destination origin is not allowed.');
}

function normalizeResponseHeaders(headers: Record<string, string | string[] | undefined>): Record<string, string> {
  const result: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    result[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : value;
  }
  return result;
}

function stripEntityHeaders(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !/^(?:content-length|content-type)$/i.test(name)));
}

function retainCrossOriginHeaders(headers: Record<string, string>, includeContentType: boolean): Record<string, string> {
  const allowed = new Set(['accept', 'accept-language', ...(includeContentType ? ['content-type'] : [])]);
  return Object.fromEntries(Object.entries(headers).filter(([name]) => allowed.has(name.toLowerCase())));
}

function isRedirect(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function assertJsonContentType(contentType: string | undefined, status: number, method: string): void {
  if (method === 'HEAD' || status === 204 || status === 304) return;
  const mediaType = contentType?.split(';', 1)[0]?.trim().toLowerCase();
  if (mediaType === 'application/json' || mediaType === 'text/json' || mediaType?.endsWith('+json')) return;
  throw new Error('HTTP response content type is not an approved JSON media type.');
}

async function readBoundedBody(body: Dispatcher.ResponseData['body'], maximum: number): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const rawChunk of body) {
    const chunk = Buffer.from(rawChunk);
    total += chunk.length;
    if (total > maximum) {
      body.destroy();
      throw new Error('HTTP response size limit exceeded.');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

function createAbortScope(
  timeoutMs: number,
  externalSignals: readonly (AbortSignal | undefined)[],
): { signal: AbortSignal; dispose(): void } {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error('HTTP request timed out.')), timeoutMs);
  const listeners = new Map<AbortSignal, () => void>();
  for (const external of externalSignals) {
    if (!external) continue;
    const onAbort = () => controller.abort(external.reason);
    listeners.set(external, onAbort);
    if (external.aborted) controller.abort(external.reason);
    else external.addEventListener('abort', onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timeout);
      for (const [external, listener] of listeners) external.removeEventListener('abort', listener);
    },
  };
}

function settleWithAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(normalizeAbortReason(signal.reason));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort);
      reject(normalizeAbortReason(signal.reason));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    operation.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw normalizeAbortReason(signal.reason);
}

function normalizeAbortReason(reason: unknown): Error {
  return reason instanceof Error ? reason : new Error('HTTP request was aborted.');
}
