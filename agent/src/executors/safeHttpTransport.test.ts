import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { test } from 'node:test';
import { UndiciSafeHttpTransport, isAllowedNetworkAddress } from './safeHttpTransport.js';

test('safe HTTP transport pins approved DNS and revalidates every redirect hop', async () => {
  let redirectedAuthorization: string | undefined;
  const target = await listen((request, response) => {
    redirectedAuthorization = request.headers.authorization;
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
      headers: { authorization: 'Bearer must-not-cross-origin' },
      allowedOrigins: [`http://start.test:${redirect.port}`, `http://target.test:${target.port}`],
      networkPolicy: { allowPrivate: true },
      timeoutMs: 2_000,
    });
    assert.equal(response.status, 200);
    assert.equal(new TextDecoder().decode(response.body), '{"ok":true}');
    assert.deepEqual(resolved, ['start.test', 'target.test']);
    assert.equal(response.redirects, 1);
    assert.equal(redirectedAuthorization, undefined);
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
