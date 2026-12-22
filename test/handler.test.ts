import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import type { Socket } from 'node:net';
import { test } from 'bun:test';
import { allowedRequest, createHandler, headerSession, limiter, teamAuthorized, type HandlerOptions, type RequestContext } from '../src/index.ts';

const TOKEN = 'team-token-with-enough-length-0123456789';
const SECOND = 'the-second-team-code-0123456789ab';
const SESSION_HEADER = 'x-example-session';
const AUTH = { authorization: `Bearer ${TOKEN}` };

type Options = Omit<HandlerOptions, 'webOrigins'> & { webOrigins?: string[] };

async function serve(options: Options) {
  const sockets = new Set<Socket>();
  const server = createServer(createHandler({ ...options, webOrigins: options.webOrigins ?? [] }));
  server.on('connection', (socket) => sockets.add(socket));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  return {
    base: `http://127.0.0.1:${address.port}`,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test('the team token is checked in full and never by prefix', () => {
  assert.equal(teamAuthorized(`Bearer ${TOKEN}`, TOKEN), true);
  assert.equal(teamAuthorized(`Bearer ${TOKEN}x`, TOKEN), false);
  assert.equal(teamAuthorized(`Bearer ${TOKEN.slice(0, -1)}`, TOKEN), false);
  assert.equal(teamAuthorized(TOKEN, TOKEN), false, 'needs the Bearer scheme');
  assert.equal(teamAuthorized(undefined, TOKEN), false);
  assert.equal(teamAuthorized('Bearer anything', undefined), false, 'no token configured means no access');
  assert.equal(teamAuthorized('Bearer ', ''), false);
});

test('a list of codes accepts each one, and nothing else', () => {
  const both = [TOKEN, SECOND];
  assert.equal(teamAuthorized(`Bearer ${TOKEN}`, both), true);
  assert.equal(teamAuthorized(`Bearer ${SECOND}`, both), true);
  assert.equal(teamAuthorized(`Bearer ${SECOND.slice(0, -1)}`, both), false);
  assert.equal(teamAuthorized(`Bearer ${TOKEN}`, [TOKEN]), true);
  assert.equal(teamAuthorized(`Bearer ${TOKEN}`, []), false, 'no codes configured means no access');
  assert.equal(teamAuthorized(`Bearer ${TOKEN}`, ['', undefined]), false);
});

test('only visible, reasonably short sessions are accepted', () => {
  assert.equal(headerSession({ [SESSION_HEADER]: 'abcDEF123%2B_-' }, SESSION_HEADER), 'abcDEF123%2B_-');
  for (const bad of ['', 'short', 'has space in it', 'new\nline-value', 'é'.repeat(20), 'a'.repeat(4097)]) {
    assert.equal(headerSession({ [SESSION_HEADER]: bad }, SESSION_HEADER), undefined, JSON.stringify(bad));
  }
  assert.equal(headerSession({}, SESSION_HEADER), undefined);
  assert.equal(headerSession({ [SESSION_HEADER]: ['a-value-123', 'b-value-123'] }, SESSION_HEADER), undefined);
});

test('the limiter allows a burst, refuses the excess, and resets after the window', () => {
  let time = 0;
  const allow = limiter({ max: 2, windowMs: 1000, now: () => time });
  assert.deepEqual([allow(), allow(), allow()], [true, true, false]);
  time = 1001;
  assert.equal(allow(), true);
});

test('only local hosts and the local web app may call a local gateway', () => {
  assert.equal(allowedRequest({ host: '127.0.0.1:8787' }), true);
  assert.equal(allowedRequest({ host: 'localhost:8787', origin: 'http://localhost:8081' }), true);
  assert.equal(allowedRequest({ host: 'evil.example:8787' }), false);
  assert.equal(allowedRequest({ host: 'localhost:8787', origin: 'https://evil.example' }), false);
  assert.equal(allowedRequest({ host: undefined }), false);
});

const echo: HandlerOptions['routes'][number]['handler'] = async (context: RequestContext) => ({ status: 200, body: context });

test('a route gets its method, query, headers, session and body, and replies with JSON', async () => {
  const server = await serve({
    teamToken: TOKEN,
    sessionHeader: SESSION_HEADER,
    routes: [{ method: ['GET', 'POST'], path: '/things', bodyLimit: 64, handler: echo }],
  });
  try {
    const response = await fetch(`${server.base}/things?a=1`, {
      method: 'POST',
      headers: { ...AUTH, [SESSION_HEADER]: 'session-of-ada-0001', 'x-other': 'yes' },
      body: '{"n":1}',
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/json');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('access-control-allow-origin'), null);
    const context = await response.json();
    assert.deepEqual(
      { method: context.method, path: context.path, query: context.query, session: context.session, body: context.body },
      { method: 'POST', path: '/things', query: 'a=1', session: 'session-of-ada-0001', body: '{"n":1}' },
    );
    assert.equal(context.headers['x-other'], 'yes');
    // A malformed session is left out, and a route without a body limit never reads one.
    const bad = await fetch(`${server.base}/things`, { method: 'POST', headers: { ...AUTH, [SESSION_HEADER]: 'has spaces' }, body: 'x' });
    assert.equal((await bad.json()).session, undefined);
    assert.equal((await fetch(`${server.base}/things`, { method: 'PUT', headers: AUTH })).status, 404, 'a method the route does not take');
  } finally {
    await server.close();
  }
});

test('a route without a body limit never reads the body', async () => {
  let seen: string | undefined;
  const server = await serve({
    teamToken: TOKEN,
    routes: [{ method: 'POST', path: '/things', handler: (context) => { seen = context.body; return { status: 200, body: {} }; } }],
  });
  try {
    assert.equal((await fetch(`${server.base}/things`, { method: 'POST', headers: AUTH, body: 'x'.repeat(1000) })).status, 200);
    assert.equal(seen, undefined);
  } finally {
    await server.close();
  }
});

test('hosted: no token, no data, and the health check stays open', async () => {
  const server = await serve({ teamToken: TOKEN, healthCheck: true, routes: [{ method: 'GET', path: '/records', handler: async () => ({ status: 200, body: { secret: 'records' } }) }] });
  const plain = await serve({ teamToken: TOKEN, routes: [] });
  try {
    for (const headers of [{} as Record<string, string>, { authorization: 'Bearer wrong' }]) {
      const response = await fetch(`${server.base}/records`, { headers });
      const text = await response.text();
      assert.equal(response.status, 401);
      assert.deepEqual(JSON.parse(text), { error: 'unauthorized' });
      assert.ok(!text.includes('records'));
    }
    assert.deepEqual(await (await fetch(`${server.base}/healthz`)).json(), { ok: true });
    assert.deepEqual(await (await fetch(`${server.base}/records`, { headers: AUTH })).json(), { secret: 'records' });
    // Without the option there is no health check.
    assert.equal((await fetch(`${plain.base}/healthz`, { headers: AUTH })).status, 404);
  } finally {
    await Promise.all([server.close(), plain.close()]);
  }
});

test('checks run in order: host and origin, method and path, token, rate limit, body', async () => {
  let limited = 0;
  const handled: string[] = [];
  const routes: HandlerOptions['routes'] = [
    {
      method: 'POST',
      path: '/limited',
      bodyLimit: 8,
      limiter: () => { limited += 1; return false; },
      handler: () => { handled.push('limited'); return { status: 200, body: {} }; },
    },
    { method: 'POST', path: '/small', bodyLimit: 8, handler: () => { handled.push('small'); return { status: 200, body: {} }; } },
  ];
  const server = await serve({ teamToken: TOKEN, routes });
  try {
    // An unknown path is 404 before the token is looked at, and never reaches a limiter.
    assert.equal((await fetch(`${server.base}/elsewhere`)).status, 404);
    assert.equal(limited, 0);
    // A known path without the token is 401, and still never reaches the limiter or the body.
    assert.equal((await fetch(`${server.base}/limited`, { method: 'POST', body: '{}' })).status, 401);
    assert.equal(limited, 0);
    // A refused call is 429 before its body is read.
    const refused = await fetch(`${server.base}/limited`, { method: 'POST', headers: AUTH, body: 'x'.repeat(100) });
    assert.equal(refused.status, 429);
    assert.deepEqual(await refused.json(), { error: 'Too many requests. Try again later.' });
    assert.equal(limited, 1);
    // A large body is 413 and the handler is not called.
    assert.equal((await fetch(`${server.base}/small`, { method: 'POST', headers: AUTH, body: 'x'.repeat(9) })).status, 413);
    assert.equal((await fetch(`${server.base}/small`, { method: 'POST', headers: AUTH, body: 'x'.repeat(8) })).status, 200);
    assert.deepEqual(handled, ['small']);
  } finally {
    await server.close();
  }
});

test('a failing handler gives a fixed 502 that quotes nothing', async () => {
  const secret = 'private detail from upstream and the body';
  const server = await serve({
    teamToken: TOKEN,
    sessionHeader: SESSION_HEADER,
    routes: [
      { method: 'POST', path: '/fails', bodyLimit: 1024, handler: async () => { throw new Error(`ECONNREFUSED ${secret}`); } },
      { method: 'GET', path: '/circular', handler: () => { const loop: Record<string, unknown> = {}; loop.self = loop; return { status: 200, body: loop }; } },
      { method: 'GET', path: '/bad-status', handler: () => ({ status: 700, body: { secret } }) as never },
      { method: 'GET', path: '/no-reply', handler: () => undefined as never },
    ],
  });
  try {
    for (const [path, init] of [
      ['/fails', { method: 'POST', headers: { ...AUTH, [SESSION_HEADER]: 'session-value-1234' }, body: `{"password":"${secret}"}` }],
      ['/circular', { headers: AUTH }],
      ['/bad-status', { headers: AUTH }],
      ['/no-reply', { headers: AUTH }],
    ] as const) {
      const response = await fetch(`${server.base}${path}`, init);
      assert.equal(response.status, 502, path);
      const text = await response.text();
      assert.deepEqual(JSON.parse(text), { error: 'The upstream service is unavailable.' });
      for (const part of [secret, TOKEN, 'session-value', 'ECONNREFUSED']) assert.ok(!text.includes(part), `${path} quotes ${part}`);
    }
  } finally {
    await server.close();
  }
});

test('a handler can send JSON text as it is, with its own status', async () => {
  const server = await serve({ teamToken: TOKEN, routes: [{ method: 'POST', path: '/relay', bodyLimit: 16, handler: () => ({ status: 401, text: '{"error":"denied"}' }) }] });
  try {
    const response = await fetch(`${server.base}/relay`, { method: 'POST', headers: AUTH, body: '{}' });
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('content-type'), 'application/json');
    assert.equal(await response.text(), '{"error":"denied"}');
  } finally {
    await server.close();
  }
});

test('hosted: either of two codes opens the service while a new code replaces an old one', async () => {
  const server = await serve({ teamToken: [TOKEN, SECOND], routes: [{ method: 'GET', path: '/records', handler: async () => ({ status: 200, body: { ok: 1 } }) }] });
  try {
    for (const code of [TOKEN, SECOND]) {
      assert.equal((await fetch(`${server.base}/records`, { headers: { authorization: `Bearer ${code}` } })).status, 200);
    }
    assert.equal((await fetch(`${server.base}/records`, { headers: { authorization: 'Bearer old-retired-code-0123456789abcd' } })).status, 401);
  } finally {
    await server.close();
  }
});

test('local mode keeps the loopback rules and needs no token', async () => {
  const server = await serve({ routes: [{ method: 'GET', path: '/records', handler: async () => ({ status: 200, body: { ok: 1 } }) }] });
  try {
    assert.deepEqual(await (await fetch(`${server.base}/records`)).json(), { ok: 1 });
    assert.equal((await fetch(`${server.base}/records`, { headers: { origin: 'http://localhost:8081' } })).headers.get('access-control-allow-origin'), 'http://localhost:8081');
    // fetch won't send a forged Host header, so use a raw request.
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const url = new URL(server.base);
      request({ host: url.hostname, port: url.port, path: '/records', headers: { host: 'evil.example' } }, (reply) => {
        reply.resume();
        resolve(reply.statusCode);
      }).on('error', reject).end();
    });
    assert.equal(status, 403);
    const other = await fetch(`${server.base}/records`, { headers: { origin: 'https://evil.example' } });
    assert.equal(other.status, 403);
    assert.equal(other.headers.get('access-control-allow-origin'), null);
    assert.equal(await other.text(), '');
  } finally {
    await server.close();
  }
});

test('hosted: configured browsers can preflight without bypassing authentication', async () => {
  const origin = 'https://app.example';
  const server = await serve({
    teamToken: TOKEN,
    webOrigins: [origin],
    sessionHeader: SESSION_HEADER,
    routes: [
      { method: 'POST', path: '/things', corsHeaders: 'authorization, content-type, x-device', handler: async () => ({ status: 200, body: {} }) },
      { method: ['GET', 'PUT'], path: '/other', handler: async () => ({ status: 200, body: {} }) },
    ],
  });
  try {
    for (const [path, method, headers] of [
      ['/things', 'POST', 'authorization, content-type, x-device, x-example-session'],
      ['/other', 'GET', 'authorization, content-type, x-example-session'],
    ] as const) {
      const url = server.base + path;
      const preflight = await fetch(url, { method: 'OPTIONS', headers: { origin, 'access-control-request-method': method, 'access-control-request-headers': headers } });
      assert.equal(preflight.status, 204, path);
      assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
      assert.equal(preflight.headers.get('access-control-allow-methods'), path === '/other' ? 'GET, PUT' : 'POST');
      assert.equal(preflight.headers.get('access-control-allow-headers'), headers);
      assert.equal(preflight.headers.get('vary'), 'origin');
      const unauthorized = await fetch(url, { method, headers: { origin } });
      assert.equal(unauthorized.status, 401);
      assert.equal(unauthorized.headers.get('access-control-allow-origin'), origin);
      const authenticated = await fetch(url, { method, headers: { origin, ...AUTH } });
      assert.equal(authenticated.status, 200);
      assert.equal(authenticated.headers.get('access-control-allow-origin'), origin);
      const unknownOrigin = await fetch(url, { method: 'OPTIONS', headers: { origin: 'https://other.example' } });
      assert.equal(unknownOrigin.status, 403);
      assert.equal(unknownOrigin.headers.get('access-control-allow-origin'), null);
      // No route at the path means no CORS reply at all.
      const missing = await fetch(`${server.base}/nowhere`, { method: 'OPTIONS', headers: { origin } });
      assert.equal(missing.status, 404);
      assert.equal(missing.headers.get('access-control-allow-origin'), null);
    }
  } finally {
    await server.close();
  }
});

test('each request is logged with a fixed route name and nothing a caller typed', async () => {
  const lines: { method: string; route: string; status: number; ms: number }[] = [];
  let time = 1000;
  const server = await serve({
    teamToken: TOKEN,
    healthCheck: true,
    sessionHeader: SESSION_HEADER,
    now: () => (time += 5),
    routes: [{ method: 'POST', path: '/things', bodyLimit: 1024, handler: async () => ({ status: 200, body: {} }) }],
    log: (entry) => lines.push(entry),
  });
  try {
    await fetch(`${server.base}/healthz`);
    await fetch(`${server.base}/things?token=abc`, { method: 'POST', headers: { ...AUTH, [SESSION_HEADER]: 'secret-session-value-1234' }, body: '{"username":"private-name"}' });
    await fetch(`${server.base}/things`, { method: 'POST', body: '{}' });
    await fetch(`${server.base}/somewhere/odd?token=abc`, { headers: AUTH });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(lines.map((l) => [l.method, l.route, l.status]), [
      ['GET', '/healthz', 200],
      ['POST', '/things', 200],
      ['POST', '/things', 401],
      ['GET', 'other', 404],
    ]);
    const text = JSON.stringify(lines);
    assert.ok(!text.includes('secret-session') && !text.includes('private-name') && !text.includes('abc') && !text.includes(TOKEN));
    assert.ok(lines.every((l) => l.ms === 5));
  } finally {
    await server.close();
  }
});

// Exercise request failures and access checks without opening a listener.
async function direct(options: Options, input: { method?: string; url?: string; headers?: Record<string, string>; body?: string; failBody?: boolean; failResponse?: boolean } = {}) {
  const { Readable } = await import('node:stream');
  const { EventEmitter } = await import('node:events');
  const req = Readable.from((async function* () {
    if (input.body) yield Buffer.from(input.body);
    if (input.failBody) throw new Error('upload disconnected secret');
  })()) as unknown as import('node:http').IncomingMessage;
  req.method = input.method ?? 'POST';
  req.url = input.url ?? '/route';
  req.headers = input.headers ?? { host: 'localhost' };
  const response = Object.assign(new EventEmitter(), {
    statusCode: 0,
    body: '',
    writeHead(status: number) { if (input.failResponse) throw new Error('disconnected'); this.statusCode = status; },
    end(body?: string | Buffer) { this.body = body?.toString() ?? ''; },
  });
  await createHandler({ ...options, webOrigins: options.webOrigins ?? [] })(req, response as unknown as import('../src/handler.ts').ReplyTarget);
  return response;
}

test('disconnected uploads and failed response writes never reject the handler promise', async () => {
  let handled = false;
  const options: Options = { routes: [{ method: 'POST', path: '/route', bodyLimit: 10, handler: () => { handled = true; return { status: 200 }; } }] };
  const response = await direct(options, { body: 'x', failBody: true });
  assert.equal(response.statusCode, 502);
  assert.deepEqual(JSON.parse(response.body), { error: 'The upstream service is unavailable.' });
  assert.equal(handled, false);
  await assert.doesNotReject(direct(options, { failBody: true, failResponse: true }));
});

test('limiters receive headers and validated sessions, allowing independent keys', async () => {
  const counts = new Map<string, number>();
  const options: Options = { teamToken: TOKEN, sessionHeader: SESSION_HEADER, routes: [{
    method: 'POST', path: '/route', limiter: ({ headers, session }) => {
      assert.equal(headers.authorization, `Bearer ${TOKEN}`);
      const key = session ?? 'anonymous';
      counts.set(key, (counts.get(key) ?? 0) + 1);
      return counts.get(key)! <= 1;
    }, handler: () => ({ status: 200 }),
  }] };
  const call = (session: string) => direct(options, { headers: { ...AUTH, [SESSION_HEADER]: session } });
  assert.equal((await call('session-one')).statusCode, 200);
  assert.equal((await call('session-one')).statusCode, 429);
  assert.equal((await call('session-two')).statusCode, 200);
  assert.equal((await call('bad')).statusCode, 200);
  assert.equal((await call('bad')).statusCode, 429);
});

test('public routes skip only the token check', async () => {
  let allow = false;
  let handled = 0;
  const route = { method: 'POST', path: '/route', public: true, bodyLimit: 2, limiter: () => allow, handler: () => { handled++; return { status: 200 }; } };
  const hosted: Options = { teamToken: TOKEN, routes: [route] };
  assert.equal((await direct(hosted, { method: 'GET' })).statusCode, 404);
  assert.equal((await direct(hosted, { url: '/other' })).statusCode, 404);
  assert.equal((await direct(hosted, { body: 'xxx' })).statusCode, 429);
  allow = true;
  assert.equal((await direct(hosted, { body: 'xxx' })).statusCode, 413);
  assert.equal((await direct(hosted, { body: 'ok' })).statusCode, 200);
  assert.equal(handled, 1);
  const local: Options = { routes: [route] };
  assert.equal((await direct(local, { headers: { host: 'evil.example' } })).statusCode, 403);
  assert.equal((await direct(local, { headers: { host: 'localhost', origin: 'https://evil.example' } })).statusCode, 403);
});

test('empty configured tokens refuse every non-public route', async () => {
  for (const teamToken of ['', [], ['', undefined]] as const) {
    const options: Options = { teamToken, routes: [{ method: 'POST', path: '/route', handler: () => ({ status: 200 }) }] };
    for (const authorization of [undefined, 'Bearer ', `Bearer ${TOKEN}`]) {
      assert.equal((await direct(options, { headers: authorization === undefined ? {} : { authorization } })).statusCode, 401);
    }
  }
});
