import type { ServerOptions } from 'socket.io';

/** Origin is a browser restriction, not a substitute for socket authentication. */
export function createSocketOptions(frontendOrigins: string[]): Partial<ServerOptions> {
  const isAllowed = (origin: string | undefined): boolean =>
    !origin || frontendOrigins.includes(origin);

  return {
    cors: {
      origin(origin, callback) {
        if (isAllowed(origin)) callback(null, true);
        else callback(new Error('Origin not allowed.'));
      },
      methods: ['GET', 'POST'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Request-Id'],
      maxAge: 600,
    },
    // CORS alone does not restrict WebSocket handshakes.
    allowRequest(req, callback) {
      callback(null, isAllowed(req.headers.origin));
    },
    maxHttpBufferSize: 16 * 1024,
    pingTimeout: 20_000,
    pingInterval: 25_000,
  };
}
