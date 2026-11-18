import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server } from 'socket.io';
import { io as client, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSocketOptions } from '../src/rooms/socket-options';

describe('Socket.IO handshake origin policy', () => {
  let http: HttpServer;
  let io: Server;
  let url: string;

  beforeAll(async () => {
    http = createServer();
    io = new Server(http, createSocketOptions(['https://allowed.example']));
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => io.close(() => resolve()));
  });

  for (const transport of ['polling', 'websocket'] as const) {
    for (const [label, origin, allowed] of [
      ['allowed', 'https://allowed.example', true],
      ['disallowed', 'https://evil.example', false],
      ['missing', undefined, true],
    ] as const) {
      it(`${allowed ? 'accepts' : 'rejects'} ${label} Origin over ${transport}`, async () => {
        const socket: Socket = client(url, {
          transports: [transport],
          extraHeaders: origin ? { Origin: origin } : {},
          reconnection: false,
          timeout: 2000,
          forceNew: true,
        });
        try {
          const connected = await new Promise<boolean>((resolve) => {
            socket.once('connect', () => resolve(true));
            socket.once('connect_error', () => resolve(false));
          });
          expect(connected).toBe(allowed);
        } finally {
          socket.disconnect();
        }
      });
    }
  }
});
