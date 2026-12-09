import { describe, expect, it, vi } from 'vitest';
import http from 'http';
import { once } from 'events';
import type { AddressInfo } from 'net';
import { createRequestAgent } from './proxy-utils';
import { AGENT_IDLE_TIMEOUT_MS } from './request-lifecycle';

describe('owned request agent idle lifetime', () => {
  it.each(['direct', 'forward proxy'])('reuses %s connections, preserves active responses and expires only free sockets', async route => {
    let count = 0;
    let finish!: () => void;
    const server = http.createServer((_req, res) => {
      if (++count === 2) {
        res.writeHead(200);
        res.flushHeaders();
        finish = () => res.end('second');
      } else {
        res.end('ok');
      }
    });
    server.keepAliveTimeout = 120_000;
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const endpoint = new URL('http://127.0.0.1:' + (server.address() as AddressInfo).port);
    const target = route === 'direct' ? endpoint : new URL('http://destination.example.test');
    const agent = createRequestAgent(target, route === 'direct' ? undefined : endpoint, {});
    const request = () => new Promise<{ req: http.ClientRequest; res: http.IncomingMessage }>((resolve, reject) => {
      const req = http.get(target, { agent }, res => resolve({ req, res }));
      req.once('error', reject);
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const firstFree = once(agent, 'free');
      const first = await request();
      const socket = first.req.socket;
      first.res.resume();
      await firstFree;
      vi.advanceTimersByTime(AGENT_IDLE_TIMEOUT_MS - 1);
      expect(socket.destroyed).toBe(false);

      const second = await request();
      expect(second.req.socket).toBe(socket);
      expect(second.req.reusedSocket).toBe(true);
      vi.advanceTimersByTime(AGENT_IDLE_TIMEOUT_MS + 1);
      expect(socket.destroyed).toBe(false);
      const secondFree = once(agent, 'free');
      second.res.resume();
      finish();
      await secondFree;

      const closed = once(socket, 'close');
      vi.advanceTimersByTime(AGENT_IDLE_TIMEOUT_MS - 1);
      expect(socket.destroyed).toBe(false);
      vi.advanceTimersByTime(1);
      await closed;
      expect(socket.destroyed).toBe(true);
      expect(Object.values(agent.freeSockets).flat()).not.toContain(socket);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      agent.destroy();
      vi.useRealTimers();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, 10000);
});
