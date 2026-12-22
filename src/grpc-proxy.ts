// Relay LMSpec streams to a private listener without enumerating RPC methods.
import { connect, type ClientHttp2Session, type ClientHttp2Stream } from 'node:http2';
import { Transform } from 'node:stream';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import type { TeamToken } from './handler.ts';
import type { GatewayHandler } from './http-server.ts';
import { authorizationHeader } from './authorization.ts';
import { headerSession, teamAuthorized } from './handler.ts';

export const LMSPEC_PATH = /^\/lmspec\.[a-z][a-z0-9_.]*\.[A-Z][A-Za-z0-9]*\/[A-Z][A-Za-z0-9]*$/;
const WEB_TYPE = /^application\/grpc-web(?:\+proto)?(?:\s*;|$)/i;
const NATIVE_TYPE = /^application\/grpc(?:\+proto)?(?:\s*;|$)/i;
const MAX_REQUEST_BYTES = 32 * 1024 * 1024;
const STREAM_IDLE_MS = 120_000;

export type GrpcProxyHandler = GatewayHandler;

function trailerFrame(trailers: Record<string, string>): Buffer {
  const body = Buffer.from(Object.entries(trailers).map(([name, value]) => `${name}: ${value}\r\n`).join(''));
  const frame = Buffer.alloc(5 + body.length);
  frame[0] = 128;
  frame.writeUInt32BE(body.length, 1);
  body.copy(frame, 5);
  return frame;
}

/** The upstream's status code. Its message is dropped: it may quote a request or a record. */
const grpcStatus = (headers: IncomingHttpHeaders): Record<string, string> | undefined => {
  const code = headers['grpc-status'];
  return typeof code === 'string' && /^(?:[0-9]|1[0-6])$/.test(code) ? { 'grpc-status': code } : undefined;
};

export interface GrpcProxyOptions {
  /** `host:port` of the listener. */
  address: string;
  instance: string;
  teamToken: TeamToken;
  webOrigins: readonly string[];
  /** The request header that carries the caller's session. */
  sessionHeader: string;
  /** Trusted upstream configuration, never taken from a request. */
  credentialProfile?: string;
}

export function createGrpcProxy({ address, instance, teamToken, webOrigins, sessionHeader, credentialProfile }: GrpcProxyOptions): GrpcProxyHandler {
  // Keep a single multiplexed loopback connection. Reconnect after the listener restarts.
  let client: ClientHttp2Session | undefined;
  const upstreamSession = (): ClientHttp2Session => {
    if (!client || client.closed || client.destroyed) {
      client = connect(`http://${address}`);
      const current = client;
      current.on('error', () => current.destroy());
      current.on('goaway', () => current.close());
    }
    return client;
  };

  return (request, response) => {
    const { origin, authorization, 'content-type': type } = request.headers;
    const cors = {
      vary: 'origin',
      ...(typeof origin === 'string' && webOrigins.includes(origin) ? { 'access-control-allow-origin': origin } : {}),
    };
    if (request.method === 'OPTIONS') {
      if (!cors['access-control-allow-origin']) {
        response.writeHead(403, cors);
        return response.end();
      }
      response.writeHead(204, {
        ...cors,
        'access-control-allow-methods': 'POST',
        'access-control-allow-headers': `authorization, content-type, ${sessionHeader}, x-grpc-web, x-user-agent, grpc-timeout, grpc-encoding, grpc-accept-encoding`,
      });
      return response.end();
    }

    const web = WEB_TYPE.test(type ?? '');
    if (request.method !== 'POST' || (!web && (!NATIVE_TYPE.test(type ?? '') || request.httpVersionMajor !== 2))) {
      response.writeHead(415, cors);
      return response.end();
    }
    const headers = {
      ...cors,
      'cache-control': 'no-store',
      'content-type': web ? 'application/grpc-web+proto' : 'application/grpc',
      ...(web ? { 'access-control-expose-headers': 'grpc-status, grpc-message, grpc-encoding' } : {}),
    };
    let finished = false;
    const finish = (trailers: Record<string, string>) => {
      if (finished || response.destroyed) return;
      finished = true;
      if (web) {
        if (!response.headersSent) response.writeHead(200, headers);
        response.end(trailerFrame(trailers));
      } else if (response.headersSent) {
        response.addTrailers(trailers);
        response.end();
      } else {
        response.writeHead(200, { ...headers, ...trailers });
        response.end();
      }
    };
    const fail = (code: number, message: string) => finish({ 'grpc-status': String(code), 'grpc-message': message });
    const session = headerSession(request.headers, sessionHeader);
    if (!teamAuthorized(authorization, teamToken) || !session) return fail(16, 'Sign in to the gateway and the connector.');

    let stream: ClientHttp2Stream;
    try {
      const encoding = request.headers['grpc-encoding'];
      const timeout = request.headers['grpc-timeout'];
      stream = upstreamSession().request({
        ':method': 'POST',
        ':path': request.url,
        'content-type': 'application/grpc',
        te: 'trailers',
        authorization: authorizationHeader(credentialProfile
          ? { instanceId: instance, profiled: { profile: credentialProfile, value: session } }
          : { instanceId: instance, blackbaudSession: session }),
        ...(typeof encoding === 'string' && /^[a-z0-9-]{1,24}$/.test(encoding) ? { 'grpc-encoding': encoding } : {}),
        ...(typeof timeout === 'string' && /^\d{1,8}[HMSmun]$/.test(timeout) ? { 'grpc-timeout': timeout } : {}),
      });
    } catch {
      return fail(14, 'The connector is unavailable.');
    }

    let trailers: Record<string, string> | undefined;
    let size = 0;
    const limit = new Transform({
      transform(chunk: Buffer, _, done) {
        size += chunk.length;
        if (size > MAX_REQUEST_BYTES) return done(new Error('RPC request too large'));
        done(null, chunk);
      },
    });
    limit.on('error', () => {
      fail(8, 'RPC request too large.');
      stream.destroy();
      request.resume();
    });
    response.on('close', () => {
      if (!finished) stream.destroy();
    });
    request.on('error', () => stream.destroy());
    stream.setTimeout(STREAM_IDLE_MS, () => {
      fail(4, 'The connector timed out.');
      stream.destroy();
    });
    stream.on('response', (incoming) => {
      const status = grpcStatus(incoming);
      if (status) trailers = status;
      if (incoming[':status'] !== 200) {
        fail(14, 'The connector returned an invalid response.');
      } else if (!trailers && !response.destroyed) {
        const encoding = incoming['grpc-encoding'];
        response.writeHead(200, {
          ...headers,
          ...(typeof encoding === 'string' ? { 'grpc-encoding': encoding } : {}),
        });
      }
    });
    stream.on('trailers', (incoming) => { trailers = grpcStatus(incoming); });
    stream.on('end', () => {
      if (trailers) finish(trailers);
      else fail(14, 'The connector did not return an RPC status.');
    });
    stream.on('error', () => fail(14, 'The connector is unavailable.'));
    // Data is copied by hand rather than piped: once a refusal has been sent, nothing more of
    // the upstream's reply, such as the body of an error, reaches the caller.
    stream.on('data', (chunk: Buffer) => {
      if (!finished && !response.destroyed) response.write(chunk);
    });
    request.pipe(limit).pipe(stream);
  };
}
