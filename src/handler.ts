// A small gateway's HTTP surface, separate from any wiring so it can be tested.
//
// Two modes. Local (no team token): loopback only. Hosted (a team token is set): every call
// needs the token, and browsers may call it from the allowed origins.
import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';

// A session is a short run of visible characters; anything else is refused before use.
const SESSION = /^[\x21-\x7e]{8,4096}$/;

/** What the handler and the proxy write to. Node's HTTP/1 and HTTP/2 responses both fit. */
export interface ReplyTarget {
  statusCode: number;
  writeHead(status: number, headers?: Record<string, string>): unknown;
  end(body?: string | Buffer): unknown;
  on(event: string, listener: (...args: never[]) => void): unknown;
}

export type TeamToken = string | readonly (string | undefined)[];

/**
 * Constant-time check of `Authorization: Bearer <token>`. `teamToken` can be one code or a list,
 * so a new code can be accepted alongside the old one while clients update.
 */
export function teamAuthorized(authorization: unknown, teamToken: TeamToken | undefined): boolean {
  const accepted = (Array.isArray(teamToken) ? teamToken : [teamToken]).filter(Boolean) as string[];
  if (!accepted.length || typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) {
    return false;
  }
  const digest = (value: string) => createHash('sha256').update(value).digest();
  const given = digest(authorization.slice('Bearer '.length));
  // Every code is compared, so the time taken doesn't say which one matched.
  return accepted.map((code) => timingSafeEqual(given, digest(code))).some(Boolean);
}

/** The session in the given header, when it is a value that is safe to use. */
export function headerSession(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name];
  return typeof value === 'string' && SESSION.test(value) ? value : undefined;
}

/** At most `max` calls per window. */
export function limiter({ max, windowMs, now = Date.now }: { max: number; windowMs: number; now?: () => number }) {
  let start = now();
  let count = 0;
  return () => {
    const current = now();
    if (current - start >= windowMs) {
      start = current;
      count = 0;
    }
    count += 1;
    return count <= max;
  };
}

/** Rejects other hosts (DNS rebinding) and other web origins. */
export function allowedRequest({ host, origin }: { host?: string; origin?: string }): boolean {
  const local = /^(localhost|127\.0\.0\.1)(:\d+)?$/;
  if (!local.test(host ?? '')) return false;
  return !origin || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}

async function readBody(request: IncomingMessage, limit: number): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) return undefined;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export interface RequestContext {
  method: string;
  path: string;
  /** The part of the URL after `?`, or an empty string. */
  query: string;
  headers: IncomingHttpHeaders;
  /** The session header's value, when one was asked for and it is well formed. */
  session?: string;
  /** The body as UTF-8 text. Set only for a route with a body limit. */
  body?: string;
}

/** `body` is sent as JSON. `text` is sent as it is, for JSON that came from elsewhere. */
export type Reply = { status: number; body?: unknown } | { status: number; text: string };

export interface Route {
  /** One method, or several when they share a handler. */
  method: string | readonly string[];
  /** The exact path, without a query string. */
  path: string;
  /** Requests with a limit have their body read; a larger body is refused. */
  bodyLimit?: number;
  /** Called before the body is read. Returning false refuses the call. */
  limiter?: (context: Pick<RequestContext, 'headers' | 'session'>) => boolean;
  /** Skips the bearer token check, while retaining all other checks. */
  public?: boolean;
  /** The request headers a browser may send, for a preflight reply. */
  corsHeaders?: string;
  handler: (context: RequestContext) => Reply | Promise<Reply>;
}

export interface HandlerOptions {
  /** Without it the gateway is local: loopback only, and no token is asked for. */
  teamToken?: TeamToken;
  /** The browser origins that may call hosted routes. */
  webOrigins: readonly string[];
  routes: readonly Route[];
  /** Answers `GET /healthz` with `{ ok: true }` before any other check. */
  healthCheck?: boolean;
  /** The request header that carries a caller's session. */
  sessionHeader?: string;
  /** Called once per request with the method, a fixed route name, the status and the time taken. */
  log?: (entry: { method: string; route: string; status: number; ms: number }) => void;
  now?: () => number;
}

export type GatewayHandler = (request: IncomingMessage, response: ReplyTarget) => Promise<void>;

const HEALTH_PATH = '/healthz';
const methodsOf = (route: Route): readonly string[] => typeof route.method === 'string' ? [route.method] : route.method;
const isReply = (status: unknown): status is number =>
  typeof status === 'number' && Number.isInteger(status) && status >= 200 && status <= 599;

export function createHandler({
  teamToken,
  webOrigins,
  routes,
  healthCheck = false,
  sessionHeader,
  log,
  now = Date.now,
}: HandlerOptions): GatewayHandler {
  const hosted = teamToken !== undefined;
  return async (request, response) => {
    let failureHeaders: Record<string, string> = { 'content-type': 'application/json', 'cache-control': 'no-store' };
    try {
      const started = now();
      const method = request.method ?? '';
      const url = request.url ?? '';
      const cut = url.indexOf('?');
      const path = cut < 0 ? url : url.slice(0, cut);
      const query = cut < 0 ? '' : url.slice(cut + 1);
      const { host, origin, authorization } = request.headers;
      const atPath = routes.filter((route) => route.path === path);
      const route = atPath.find((candidate) => methodsOf(candidate).includes(method));
      const isHealth = healthCheck && method === 'GET' && path === HEALTH_PATH;
      const name = isHealth ? HEALTH_PATH : route?.path ?? 'other';
      if (log) {
        response.on('finish', () => log({ method, route: name, status: response.statusCode, ms: now() - started }));
      }
      // A log line carries a fixed route name, so it can't hold anything a caller typed.
      const allowedOrigin = typeof origin === 'string' && webOrigins.includes(origin) ? origin : undefined;
      const cors = hosted
        ? atPath.length
          ? { vary: 'origin', ...(allowedOrigin ? { 'access-control-allow-origin': allowedOrigin } : {}) }
          : {}
        : // Local mode: every other origin is refused below.
          typeof origin === 'string'
          ? { 'access-control-allow-origin': origin, vary: 'origin' }
          : {};
      const json = {
        'content-type': 'application/json',
        'cache-control': 'no-store',
      };
      failureHeaders = { ...json, ...cors };
      const replyWith = (status: number) => response.writeHead(status, failureHeaders);
      const send = (status: number, body: unknown) => {
        replyWith(status);
        // A 204 has no body.
        response.end(status === 204 ? undefined : JSON.stringify(body));
      };

      // Host and origin.
      if (!hosted && !allowedRequest({ host, origin })) {
        response.writeHead(403);
        response.end();
        return;
      }
      if (isHealth) return send(200, { ok: true });
      // A browser sends a preflight without credentials, so it is answered before the token check.
      if (method === 'OPTIONS') {
        if (!atPath.length) return send(404, { error: 'not found' });
        if (hosted && !allowedOrigin) return send(403, { error: 'origin not allowed' });
        const allowHeaders = [
          ...new Set([...atPath.flatMap((candidate) => (candidate.corsHeaders ?? 'authorization, content-type').split(', ')), ...(sessionHeader ? [sessionHeader] : [])]),
        ];
        response.writeHead(204, {
          ...cors,
          'access-control-allow-methods': [...new Set(atPath.flatMap(methodsOf))].join(', '),
          'access-control-allow-headers': allowHeaders.join(', '),
        });
        response.end();
        return;
      }

      // Method and path.
      if (!route) return send(404, { error: 'not found' });
      // Authorization.
      if (hosted && !route.public && !teamAuthorized(authorization, teamToken)) return send(401, { error: 'unauthorized' });
      // Rate limit.
      const session = sessionHeader ? headerSession(request.headers, sessionHeader) : undefined;
      if (route.limiter && !route.limiter({ headers: request.headers, session })) return send(429, { error: 'Too many requests. Try again later.' });
      // Body.
      let body: string | undefined;
      if (route.bodyLimit !== undefined) {
        body = await readBody(request, route.bodyLimit);
        if (body === undefined) return send(413, { error: 'too large' });
      }
      const reply = await route.handler({
        method,
        path,
        query,
        headers: request.headers,
        ...(sessionHeader ? { session } : {}),
        ...(body === undefined ? {} : { body }),
      });
      if (!isReply(reply?.status)) throw new Error('bad reply');
      // Serialized inside the try, so a failure still leaves the reply unwritten.
      const text = 'text' in reply ? reply.text : JSON.stringify(reply.body);
      replyWith(reply.status);
      response.end(text);
    } catch {
      // The handler's error may quote a request, a credential or an upstream reply, so it is dropped.
      try {
        response.writeHead(502, failureHeaders);
        response.end(JSON.stringify({ error: 'The upstream service is unavailable.' }));
      } catch {
        // A disconnected client may no longer accept a response.
      }
    }
  };
}
