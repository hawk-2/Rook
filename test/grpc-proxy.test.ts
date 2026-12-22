import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type Server, type Socket } from 'node:net';
import { connect, createServer as createHttp2Server, type ClientHttp2Session, type Http2Server, type Http2ServerRequest, type Http2ServerResponse, type ServerHttp2Session } from 'node:http2';
import { test } from 'bun:test';
import { authorizationHeader, createGatewayServer, createGrpcProxy, LMSPEC_PATH } from '../src/index.ts';

const method = '/lmspec.example.v1.FutureService/AddedLater';
const teamToken = 'fixture-team-code-with-enough-characters';
const session = 'fixture-session';
const sessionHeader = 'x-example-session';
const origin = 'https://app.example';
const requestFrame = Buffer.from([0, 0, 0, 0, 1, 42]);

async function listen(server: Http2Server | Server): Promise<string> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  return `127.0.0.1:${address.port}`;
}

function rpc(client: ClientHttp2Session, path: string, headers: Record<string, string> = {}) {
  return new Promise<{ head: Record<string, unknown>; trailers?: Record<string, unknown>; body: Buffer }>((resolve, reject) => {
    const stream = client.request({ ':method': 'POST', ':path': path, 'content-type': 'application/grpc', ...headers });
    const chunks: Buffer[] = [];
    let head: Record<string, unknown>;
    let trailers: Record<string, unknown>;
    stream.on('response', (value) => { head = value; });
    stream.on('trailers', (value) => { trailers = value; });
    stream.on('data', (value: Buffer) => chunks.push(value));
    stream.on('end', () => resolve({ head, trailers, body: Buffer.concat(chunks) }));
    stream.on('error', reject);
    stream.end(requestFrame);
  });
}

interface Upstream {
  server: Http2Server;
  calls: { authorization?: string; forwardedSession?: string | string[]; path?: string; body: Buffer }[];
}

type Reply = (request: Http2ServerRequest, response: Http2ServerResponse, call: Upstream['calls'][number]) => void;

async function upstream(reply: Reply): Promise<Upstream> {
  const calls: Upstream['calls'] = [];
  const server = createHttp2Server((request: Http2ServerRequest, response: Http2ServerResponse) => {
    const body: Buffer[] = [];
    request.on('data', (chunk: Buffer) => body.push(chunk));
    request.on('end', () => {
      const call = {
        authorization: request.headers.authorization,
        forwardedSession: request.headers[sessionHeader],
        path: request.url,
        body: Buffer.concat(body),
      };
      calls.push(call);
      reply(request, response, call);
    });
  });
  return { server, calls };
}

const okReply: Reply = (request, response) => {
  response.writeHead(200, { 'content-type': 'application/grpc' });
  response.write(requestFrame);
  response.addTrailers({ 'grpc-status': '0' });
  response.end();
};

async function setup(reply = okReply) {
  const remote = await upstream(reply);
  const address = await listen(remote.server);
  const proxy = createGrpcProxy({ address, instance: 'fixture', teamToken, webOrigins: [origin], sessionHeader });
  const gateway = createGatewayServer((request, response) => {
    if (request.url === '/healthz') return response.end('ok');
    return proxy(request, response);
  }, true) as Server;
  const sockets = new Set<Socket>();
  gateway.on('connection', (socket) => sockets.add(socket));
  const sessions = new Set<ServerHttp2Session>();
  remote.server.on('session', (connection) => sessions.add(connection));
  const url = `http://${await listen(gateway)}`;
  const client = connect(url);
  return {
    client,
    url,
    remote,
    close: async () => {
      client.destroy();
      for (const socket of sockets) socket.destroy();
      for (const connection of sessions) connection.destroy();
      await Promise.all([gateway, remote.server].map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    },
  };
}

test('only LMSpec service paths are meant for the proxy', () => {
  assert.equal(LMSPEC_PATH.test(method), true);
  assert.equal(LMSPEC_PATH.test('/grpc.reflection.v1.ServerReflection/ServerReflectionInfo'), false);
});

test('methods are relayed with per-user auth and native or web trailers', async () => {
  const { client, url, remote, close } = await setup();
  try {
    assert.equal(await (await fetch(`${url}/healthz`)).text(), 'ok');
    const denied = await rpc(client, method, { authorization: `Bearer ${teamToken}` });
    assert.equal(denied.head['grpc-status'], '16');    assert.equal(remote.calls.length, 0);
    const metadata = { authorization: `Bearer ${teamToken}`, [sessionHeader]: session };
    const native = await rpc(client, method, metadata);
    assert.equal(native.trailers?.['grpc-status'], '0');
    assert.deepEqual(native.body, requestFrame);
    const web = await rpc(client, method, { ...metadata, origin, 'content-type': 'application/grpc-web+proto' });
    assert.equal(web.head['access-control-allow-origin'], origin);
    assert.deepEqual(web.body.subarray(0, 6), requestFrame);
    assert.equal(web.body[6], 128);
    assert.equal(web.body.subarray(11).toString(), 'grpc-status: 0\r\n');
    assert.equal(remote.calls.length, 2);
    for (const call of remote.calls) {
      assert.equal(call.path, method);
      assert.equal(call.authorization, authorizationHeader({ instanceId: 'fixture', blackbaudSession: session }));
      assert.equal(call.forwardedSession, undefined);
      assert.deepEqual(call.body, requestFrame);
    }
  } finally {
    await close();
  }
});

test('refusals carry a fixed message and never the token, the session or an upstream error', async () => {
  let mode: 'bad-message' | 'no-status' | 'http-error' = 'bad-message';
  const { client, remote, close } = await setup((request, response) => {
    if (mode === 'bad-message') {
      response.writeHead(200, { 'content-type': 'application/grpc' });
      response.addTrailers({ 'grpc-status': '5', 'grpc-message': `upstream detail ${session} ${teamToken}` });
      response.end();
    } else if (mode === 'no-status') {
      response.writeHead(200, { 'content-type': 'application/grpc' });
      response.end();
    } else {
      response.writeHead(503, { 'content-type': 'text/plain', 'x-detail': teamToken });
      response.end(`upstream detail ${session}`);
    }
    void request;
  });
  try {
    const metadata = { authorization: `Bearer ${teamToken}`, [sessionHeader]: session };
    const shown: string[] = [];
    for (const [current, status] of [['bad-message', '5'], ['no-status', '14'], ['http-error', '14']] as const) {
      mode = current;
      const native = await rpc(client, method, metadata);
      // Before the reply starts, the status goes in the headers; otherwise in trailers.
      assert.equal(native.head['grpc-status'] ?? native.trailers?.['grpc-status'], status, current);
      const web = await rpc(client, method, { ...metadata, origin, 'content-type': 'application/grpc-web+proto' });
      assert.equal(web.body[0], 128);
      const trailer = web.body.subarray(5).toString();
      assert.ok(trailer.startsWith(`grpc-status: ${status}\r\n`), trailer);
      if (current === 'bad-message') {
        assert.equal(native.trailers?.['grpc-message'] ?? native.head['grpc-message'], undefined);
        assert.equal(trailer, 'grpc-status: 5\r\n');
      } else {
        assert.match(trailer, /^grpc-status: 14\r\ngrpc-message: The connector (did not return an RPC status|returned an invalid response)\.\r\n$/);
      }
      shown.push(JSON.stringify([native.head, native.trailers, native.body.toString(), web.head, trailer]));
    }
    // Only the status code is relayed: the upstream's message, body and headers are dropped.
    const text = shown.join('\n');
    assert.ok(!text.includes('upstream detail') && !text.includes(teamToken) && !text.includes(session), text);
    // Without the token, or without a session, the caller gets a fixed sign-in message and the
    // upstream sees nothing.
    const calls = remote.calls.length;
    const web = await rpc(client, method, { origin, 'content-type': 'application/grpc-web+proto', authorization: `Bearer ${teamToken}` });
    const trailer = web.body.subarray(5).toString();
    assert.equal(trailer, `grpc-status: 16\r\ngrpc-message: Sign in to the gateway and the connector.\r\n`);
    assert.equal((await rpc(client, method, { authorization: `Bearer ${teamToken}x`, [sessionHeader]: session })).head['grpc-status'], '16');
    assert.equal((await rpc(client, method, { authorization: `Bearer ${teamToken}`, [sessionHeader]: 'has spaces' })).head['grpc-status'], '16');
    assert.equal(remote.calls.length, calls);
  } finally {
    await close();
  }
});

test('preflight needs an allowed origin, and other content types are refused', async () => {
  const { url, remote, close } = await setup();
  try {
    const allowed = await fetch(`${url}${method}`, { method: 'OPTIONS', headers: { origin } });
    assert.equal(allowed.status, 204);
    assert.equal(allowed.headers.get('access-control-allow-origin'), origin);
    assert.equal(allowed.headers.get('access-control-allow-methods'), 'POST');
    assert.ok(allowed.headers.get('access-control-allow-headers')?.includes(sessionHeader));
    const other = await fetch(`${url}${method}`, { method: 'OPTIONS', headers: { origin: 'https://other.example' } });
    assert.equal(other.status, 403);
    assert.equal(other.headers.get('access-control-allow-origin'), null);
    const wrongType = await fetch(`${url}${method}`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain', authorization: `Bearer ${teamToken}` },
      body: 'x',
    });
    assert.equal(wrongType.status, 415);
    assert.equal(remote.calls.length, 0);
  } finally {
    await close();
  }
});
