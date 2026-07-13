import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { test } from 'node:test';
import { UndiciSafeHttpTransport, isAllowedNetworkAddress } from './safeHttpTransport.js';

test('safe HTTP transport pins approved DNS and revalidates every redirect hop', async () => {
  let redirectedAuthorization: string | undefined;
  let redirectedApiKey: string | undefined;
  let redirectedAuthToken: string | undefined;
  let redirectedSession: string | undefined;
  let redirectedTrace: string | undefined;
  let redirectedSignature: string | undefined;
  let redirectedAccessKey: string | undefined;
  let redirectedCustom: string | undefined;
  let redirectedAccept: string | undefined;
  const target = await listen((request, response) => {
    redirectedAuthorization = request.headers.authorization;
    redirectedApiKey = request.headers['x-api-key'] as string | undefined;
    redirectedAuthToken = request.headers['x-auth-token'] as string | undefined;
    redirectedSession = request.headers['x-session-id'] as string | undefined;
    redirectedTrace = request.headers['x-trace-id'] as string | undefined;
    redirectedSignature = request.headers['x-signature'] as string | undefined;
    redirectedAccessKey = request.headers['x-access-key'] as string | undefined;
    redirectedCustom = request.headers['x-custom'] as string | undefined;
    redirectedAccept = request.headers.accept;
    response.setHeader('content-type', 'application/json');
    response.end('{"ok":true}');
  });
  const redirect = await listen((_, response) => {
    response.statusCode = 302;
    response.setHeader('location', `http://target.test:${target.port}/final`);
    response.end();
  });
  const resolved: string[] = [];
  const transport = new UndiciSafeHttpTransport({
    resolve: async (hostname) => {
      resolved.push(hostname);
      return [{ address: '127.0.0.1', family: 4 }];
    },
  });
  try {
    const response = await transport.request({
      method: 'GET',
      url: `http://start.test:${redirect.port}/go`,
      headers: {
        authorization: 'Bearer must-not-cross-origin',
        'x-api-key': 'must-not-cross-origin',
        'x-auth-token': 'must-not-cross-origin',
        'x-session-id': 'must-not-cross-origin',
        'x-trace-id': 'safe-trace',
        'x-signature': 'must-not-cross-origin',
        'x-access-key': 'must-not-cross-origin',
        'x-custom': 'must-not-cross-origin',
        accept: 'application/json',
      },
      allowedOrigins: [`http://start.test:${redirect.port}`, `http://target.test:${target.port}`],
      networkPolicy: { allowPrivate: true },
      timeoutMs: 2_000,
    });
    assert.equal(response.status, 200);
    assert.equal(new TextDecoder().decode(response.body), '{"ok":true}');
    assert.deepEqual(resolved, ['start.test', 'target.test']);
    assert.equal(response.redirects, 1);
    assert.equal(redirectedAuthorization, undefined);
    assert.equal(redirectedApiKey, undefined);
    assert.equal(redirectedAuthToken, undefined);
    assert.equal(redirectedSession, undefined);
    assert.equal(redirectedTrace, undefined);
    assert.equal(redirectedSignature, undefined);
    assert.equal(redirectedAccessKey, undefined);
    assert.equal(redirectedCustom, undefined);
    assert.equal(redirectedAccept, 'application/json');
  } finally {
    await transport.close();
    await close(redirect.server);
    await close(target.server);
  }
});

test('cross-origin redirects retain content type only when 307 preserves the request body', async () => {
  const received: Array<{ method?: string; contentType?: string; body: string }> = [];
  const target = await listen((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      received.push({ method: request.method, contentType: request.headers['content-type'], body: Buffer.concat(chunks).toString('utf8') });
      response.setHeader('content-type', 'application/json');
      response.end('{}');
    });
  });
  const redirect = await listen((request, response) => {
    response.statusCode = request.url === '/preserve' ? 307 : 303;
    response.setHeader('location', `http://body-target.test:${target.port}/target`);
    response.end();
  });
  const transport = new UndiciSafeHttpTransport({ resolve: async () => [{ address: '127.0.0.1', family: 4 }] });
  const allowedOrigins = [`http://body-start.test:${redirect.port}`, `http://body-target.test:${target.port}`];
  try {
    for (const path of ['/preserve', '/switch']) {
      await transport.request({
        method: 'POST', url: `http://body-start.test:${redirect.port}${path}`,
        headers: { 'content-type': 'application/json', 'x-custom': 'drop' }, body: '{}',
        allowedOrigins, networkPolicy: { allowPrivate: true }, timeoutMs: 1_000,
      });
    }
    assert.deepEqual(received, [
      { method: 'POST', contentType: 'application/json', body: '{}' },
      { method: 'GET', contentType: undefined, body: '' },
    ]);
  } finally {
    await transport.close();
    await close(redirect.server);
    await close(target.server);
  }
});

test('301 and 302 preserve entity metadata for PUT and PATCH but switch POST to GET', async () => {
  const received: Array<{ method?: string; contentType?: string; custom?: string; body: string }> = [];
  const target = await listen((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      received.push({
        method: request.method,
        contentType: request.headers['content-type'],
        custom: request.headers['x-custom'] as string | undefined,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      response.setHeader('content-type', 'application/json');
      response.end('{}');
    });
  });
  const redirect = await listen((request, response) => {
    response.statusCode = request.url === '/put' ? 301 : 302;
    response.setHeader('location', `http://entity-target.test:${target.port}/target`);
    response.end();
  });
  const transport = new UndiciSafeHttpTransport({ resolve: async () => [{ address: '127.0.0.1', family: 4 }] });
  const allowedOrigins = [`http://entity-start.test:${redirect.port}`, `http://entity-target.test:${target.port}`];
  try {
    for (const [path, method] of [['/put', 'PUT'], ['/patch', 'PATCH'], ['/post', 'POST']] as const) {
      await transport.request({
        method, url: `http://entity-start.test:${redirect.port}${path}`,
        headers: { 'content-type': 'application/json', 'x-custom': 'drop' }, body: '{}',
        allowedOrigins, networkPolicy: { allowPrivate: true }, timeoutMs: 1_000,
      });
    }
    assert.deepEqual(received, [
      { method: 'PUT', contentType: 'application/json', custom: undefined, body: '{}' },
      { method: 'PATCH', contentType: 'application/json', custom: undefined, body: '{}' },
      { method: 'GET', contentType: undefined, custom: undefined, body: '' },
    ]);
  } finally {
    await transport.close();
    await close(redirect.server);
    await close(target.server);
  }
});

test('safe HTTP transport applies one authoritative timeout across DNS and all hops', async () => {
  let releaseDns: (() => void) | undefined;
  const transport = new UndiciSafeHttpTransport({
    resolve: () => new Promise<never>((resolve) => { releaseDns = () => resolve([] as never); }),
  });
  const started = Date.now();
  const result = await Promise.race([
    transport.request({
      method: 'GET', url: 'https://hung-dns.test/', allowedOrigins: ['https://hung-dns.test'],
      networkPolicy: { allowPrivate: false }, timeoutMs: 40,
    }).then(() => 'resolved', () => 'rejected'),
    new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 250)),
  ]);
  assert.equal(result, 'rejected');
  assert(Date.now() - started < 200);
  releaseDns?.();
  await transport.close();
});

test('close aborts blocked DNS, waits for active operations, and prevents late network I/O', async () => {
  let releaseDns: ((addresses: Array<{ address: string; family: 4 }>) => void) | undefined;
  let hits = 0;
  const fixture = await listen((_, response) => {
    hits += 1;
    response.setHeader('content-type', 'application/json');
    response.end('{}');
  });
  const transport = new UndiciSafeHttpTransport({
    resolve: () => new Promise((resolve) => { releaseDns = resolve; }),
  });
  const request = transport.request({
    method: 'GET', url: `http://late.test:${fixture.port}/`, allowedOrigins: [`http://late.test:${fixture.port}`],
    networkPolicy: { allowPrivate: true }, timeoutMs: 10_000,
  });
  const firstClose = transport.close();
  const secondClose = transport.close();
  await Promise.all([firstClose, secondClose]);
  releaseDns?.([{ address: '127.0.0.1', family: 4 }]);
  await assert.rejects(request);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(hits, 0);
  await close(fixture.server);
});

test('close aborts an active fetch and settles idempotently', async () => {
  let hitResolve: (() => void) | undefined;
  const hit = new Promise<void>((resolve) => { hitResolve = resolve; });
  const fixture = await listen((_, response) => {
    hitResolve?.();
    response.setHeader('content-type', 'application/json');
  });
  const transport = new UndiciSafeHttpTransport({ resolve: async () => [{ address: '127.0.0.1', family: 4 }] });
  const request = transport.request({
    method: 'GET', url: `http://active.test:${fixture.port}/`, allowedOrigins: [`http://active.test:${fixture.port}`],
    networkPolicy: { allowPrivate: true }, timeoutMs: 10_000,
  });
  await hit;
  await Promise.all([transport.close(), transport.close()]);
  await assert.rejects(request);
  await close(fixture.server);
});

test('safe HTTP transport rejects SSRF address classes, mixed DNS and userinfo before I/O', async () => {
  assert.equal(isAllowedNetworkAddress('93.184.216.34', { allowPrivate: false }), true);
  for (const address of ['127.0.0.1', '::1', '::ffff:127.0.0.1', '10.0.0.1']) {
    assert.equal(isAllowedNetworkAddress(address, { allowPrivate: false }), false, address);
  }
  assert.equal(isAllowedNetworkAddress('127.0.0.1', { allowPrivate: true }), true);
  assert.equal(isAllowedNetworkAddress('169.254.169.254', { allowPrivate: true }), false);
  assert.equal(isAllowedNetworkAddress('fe80::1', { allowPrivate: true }), false);

  const mixed = new UndiciSafeHttpTransport({
    resolve: async () => [{ address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 }],
  });
  await assert.rejects(mixed.request({
    method: 'GET', url: 'http://mixed.test/', allowedOrigins: ['http://mixed.test'],
    networkPolicy: { allowPrivate: false }, timeoutMs: 200,
  }), /network policy/i);
  await assert.rejects(mixed.request({
    method: 'GET', url: 'http://user:pass@mixed.test/', allowedOrigins: ['http://mixed.test'],
    networkPolicy: { allowPrivate: false }, timeoutMs: 200,
  }), /credentials|userinfo/i);
  await assert.rejects(mixed.request({
    method: 'GET', url: 'http://other.test/', allowedOrigins: ['http://mixed.test'],
    networkPolicy: { allowPrivate: false }, timeoutMs: 200,
  }), /origin/i);
  await mixed.close();
});

test('safe HTTP transport rejects raw leading, trailing, and Unicode whitespace in URLs', async () => {
  const transport = new UndiciSafeHttpTransport({ resolve: async () => [{ address: '127.0.0.1', family: 4 }] });
  try {
    for (const url of [' http://whitespace.test/', 'http://whitespace.test/ ', '\u2003http://whitespace.test/', 'http://whitespace.test/\u2003']) {
      await assert.rejects(transport.request({
        method: 'GET', url, allowedOrigins: ['http://whitespace.test'],
        networkPolicy: { allowPrivate: true }, timeoutMs: 200,
      }), /invalid|whitespace/i, url);
    }
  } finally {
    await transport.close();
  }
});

test('safe HTTP transport enforces response content type and streaming byte cap', async () => {
  const fixture = await listen((request, response) => {
    response.setHeader('content-type', request.url === '/text' ? 'text/html' : 'application/json');
    response.end('x'.repeat(256));
  });
  const transport = new UndiciSafeHttpTransport({
    resolve: async () => [{ address: '127.0.0.1', family: 4 }],
    maxResponseBytes: 64,
  });
  try {
    const request = (path: string) => transport.request({
      method: 'GET', url: `http://content.test:${fixture.port}${path}`,
      allowedOrigins: [`http://content.test:${fixture.port}`], networkPolicy: { allowPrivate: true }, timeoutMs: 1_000,
    });
    await assert.rejects(request('/text'), /content type/i);
    await assert.rejects(request('/json'), /response size/i);
  } finally {
    await transport.close();
    await close(fixture.server);
  }
});

test('safe HTTP transport rejects redirect limits above the hard policy maximum', () => {
  assert.throws(() => new UndiciSafeHttpTransport({ maxRedirects: 6 }), /redirect limit/i);
  assert.doesNotThrow(() => new UndiciSafeHttpTransport({ maxRedirects: 5 }));
});

async function listen(handler: (request: IncomingMessage, response: ServerResponse) => void): Promise<{ server: Server; port: number }> {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  assert(address && typeof address === 'object');
  return { server, port: address.port };
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}
