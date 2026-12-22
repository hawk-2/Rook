// The HTTP/1 plus HTTP/2 server. Its handler sees plain request and response objects.
import { createServer as createHttp1Server } from 'node:http';
import { createServer as createHttp2Server, type Http2ServerRequest, type Http2ServerResponse } from 'node:http2';
import { createServer as createTcpServer } from 'node:net';
import type { IncomingMessage } from 'node:http';
import type { ReplyTarget } from './handler.ts';

/** A reply target that can also stream bytes and carry gRPC trailers, as HTTP/1 and HTTP/2 responses can. */
export interface StreamTarget extends ReplyTarget {
  headersSent: boolean;
  destroyed: boolean;
  write(chunk: Buffer): unknown;
  addTrailers(trailers: Record<string, string>): unknown;
}

/** Every handler here takes these, so the proxy and the JSON handler can be composed. */
export type GatewayHandler = (request: IncomingMessage, response: StreamTarget) => unknown;

/**
 * `http2` serves HTTP/2 and HTTP/1 on one port. It returns a TCP server rather than an HTTP one,
 * so `listen` and `close` work the same in both cases.
 */
export function createGatewayServer(handler: GatewayHandler, http2 = false) {
  const http1 = createHttp1Server(handler);
  if (!http2) return http1;

  // A public proxy in front may use h2c. Its machine health check can still arrive over HTTP/1.
  const h2 = createHttp2Server(handler as unknown as (request: Http2ServerRequest, response: Http2ServerResponse) => void);
  return createTcpServer((socket) => {
    const onTimeout = () => socket.destroy();
    socket.setTimeout(5000, onTimeout);
    const dispatch = () => {
      const prefix = socket.read(3);
      if (!prefix) return;
      socket.off('readable', dispatch);
      socket.off('timeout', onTimeout);
      socket.setTimeout(0);
      socket.unshift(prefix);
      // Every HTTP/2 request starts with the preface `PRI * HTTP/2.0`.
      const server = prefix.toString() === 'PRI' ? h2 : http1;
      server.emit('connection', socket);
      socket.resume();
    };
    socket.on('readable', dispatch);
  });
}
