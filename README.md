# @hawk2/rook

Plumbing for a small Node HTTP gateway: a JSON request handler with bearer auth, CORS, rate
limiting and body limits, an HTTP/1 plus HTTP/2 server, an LMSpec authorization header, a gRPC
relay, and a small per-student JSON store for Postgres. It has no routes, names or data of its own: the caller passes
all of them.

## Exports

```ts
import {
  AuthorizationError, authorizationHeader, savedAuthorization,
  createStudentStore, studentKey,
  allowedRequest, createHandler, headerSession, limiter, teamAuthorized,
  createGatewayServer, LMSPEC_PATH, createGrpcProxy,
} from '@hawk2/rook';
```

- `createHandler({ routes, teamToken?, webOrigins, healthCheck?, sessionHeader?, log?, now? })`
  returns a Node request listener. Each route is `{ method, path, bodyLimit?, limiter?, public?, corsHeaders?, handler }`.
  For every request it checks, in this order: host and origin, then method and path, then the
  bearer token, then the route's limiter, then the body size. A limiter receives `{ headers, session }`
  and may use these to limit by key; zero-argument limiters also work. A `public: true` route
  skips the token check only. An empty token or a list without a usable token refuses all
  non-public routes. A handler receives
  `{ method, path, query, headers, session?, body? }` and returns `{ status, body }` (sent as
  JSON) or `{ status, text }` (sent as it is). With a `teamToken` every call needs
  `Authorization: Bearer <token>`, checked in constant time, and browsers may call routes from
  `webOrigins`. Without one the gateway is local: it answers only `localhost` and `127.0.0.1`
  hosts and origins, and asks for no token. Local mode trusts the Host header, so the server
  must listen on `127.0.0.1` when no token is set. A deployment should refuse to start without
  a token. `healthCheck: true` answers `GET /healthz` with
  `{ ok: true }` before any other check. `sessionHeader` names a request header whose value is
  passed to handlers as `session`, only when it is 8 to 4096 visible ASCII characters.
- `limiter({ max, windowMs, now? })` returns a function to use as a route's `limiter`.
- `teamAuthorized(authorization, teamToken)`, `headerSession(headers, name)`,
  `allowedRequest({ host, origin })`: the checks the handler uses, on their own.
- `createGatewayServer(handler, http2?)`: an HTTP/1 server, or with `http2` one TCP port that
  serves HTTP/2 and HTTP/1.
- `authorizationHeader({ instanceId, blackbaudSession?, fixtureSubject? })` builds the
  `LMSpec` header and throws `AuthorizationError` without quoting the credential.
  `savedAuthorization({ sessionVariable, fileVariable, file, instanceVariable, defaultInstance, env?, read?, home? })`
  reads a saved login from the environment or a file. Both are injectable.
- `createGrpcProxy({ address, instance, teamToken, webOrigins, sessionHeader })` relays gRPC and
  gRPC-Web calls to one private listener, swapping the caller's token and session for an
  LMSpec authorization header. It does not check the path itself: the caller dispatches with
  `LMSPEC_PATH.test(request.url)`.
- `createStudentStore(sql, { now? })` returns `{ read(student, document), save(student, document, data, startedAt?) }`
  over a table `student_documents`, created on first use under an advisory lock. The `sql`
  function is any tagged template with a `begin` method, as Bun's Postgres client has.
  `studentKey(ref, { provider, instance, kind })` builds the storage key from an identity.

```ts
const handle = createHandler({
  teamToken,
  webOrigins,
  healthCheck: true,
  routes: [
    {
      method: 'POST',
      path: '/things',
      bodyLimit: 64 * 1024,
      limiter: limiter({ max: 30, windowMs: 60_000 }),
      handler: async ({ body }) => ({ status: 200, body: { length: body?.length ?? 0 } }),
    },
  ],
  log: ({ method, route, status, ms }) => console.log(`req ${method} ${route} ${status} ${ms}ms`),
});
const proxy = createGrpcProxy({ address, instance, teamToken, webOrigins, sessionHeader: 'x-session' });
createGatewayServer((request, response) =>
  LMSPEC_PATH.test(request.url ?? '') ? proxy(request, response) : handle(request, response),
).listen(8787, '127.0.0.1');
```

## Fixed replies

Replies the gateway makes itself never contain anything from the request. A route that throws,
that returns a status outside 200 to 599, or that returns a body that cannot be serialized gives
`502 {"error":"The upstream service is unavailable."}`. A body over the limit gives `413`, a
refused limiter `429`, a bad token `401`, an unknown method or path `404`, and a preflight from
an origin that is not allowed `403`. Log lines carry the method, the route's own path or
`other`, the status and the time taken. The proxy relays only the upstream's `grpc-status`
code: its `grpc-message` and the body of a failed reply are dropped, and its own refusals are
fixed sentences.

## Not included

Routes and their handlers, snapshot mapping and topic matching, and configuration names, defaults
and environment variables. The stored-file names of the authorization reader and the session
header are parameters.

## Routing details

- A route's path is matched without its query string, and the query is passed to the handler.
- An unknown method or path is answered `404` before the token is checked.
- The proxy does not relay the upstream's `grpc-message`.
- A preflight is answered in local mode too.

## Development

Run `bun install` and `bun run test` from this repository. The entry point is `src/index.ts`.

For LMSpec 1.1, supply `profiled: { profile, value }` with the configured instance ID to `authorizationHeader`. Set `credentialProfile` on the proxy for an upstream that accepts it. Never choose a profile from a caller-controlled header. The legacy session and fixture arms remain available individually.
