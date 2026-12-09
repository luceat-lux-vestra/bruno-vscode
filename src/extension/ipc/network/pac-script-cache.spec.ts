import { describe, expect, it, vi } from 'vitest';
import https from 'https';
import http from 'http';
import type { AddressInfo } from 'net';
import { proxyTestTls, destinationTestTls } from './proxy-test-tls.fixture';
import { getPacScript } from './pac-script-cache';
import * as lifecycle from './request-lifecycle';

const listen = async (server: http.Server | https.Server): Promise<string> => {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return 'http' + (server instanceof https.Server ? 's' : '') + '://127.0.0.1:' +
    (server.address() as AddressInfo).port;
};

const close = (server: http.Server | https.Server): Promise<void> => {
  server.closeAllConnections();
  return new Promise(resolve => server.close(() => resolve()));
};

describe('PAC download cache', () => {
  it('deduplicates concurrent downloads, expires using monotonic time and retries failures', async () => {
    let downloads = 0;
    const server = http.createServer((_req, res) => {
      downloads++;
      if (downloads === 2) {
        res.writeHead(503);
        res.end();
      } else {
        res.end(downloads === 1 ? 'first' : 'second');
      }
    });
    const clock = vi.spyOn(lifecycle, 'monotonicNow').mockReturnValue(100);
    const source = (await listen(server)) + '/cache.pac';
    try {
      expect(await Promise.all([getPacScript(source, {}), getPacScript(source, {})])).toEqual(['first', 'first']);
      expect(downloads).toBe(1);
      // A wall-clock change does not affect the monotonic expiry.
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + 60 * 60 * 1000);
      expect(await getPacScript(source, {})).toBe('first');
      vi.useRealTimers();
      expect(downloads).toBe(1);
      clock.mockReturnValue(100 + 5 * 60 * 1000);
      expect(await getPacScript(source, {})).toBeUndefined();
      expect(await getPacScript(source, {})).toBe('second');
      expect(downloads).toBe(3);
    } finally {
      vi.useRealTimers();
      clock.mockRestore();
      await close(server);
    }
  }, 15000);

  it('keeps one shared download alive when a caller cancels', async () => {
    let downloads = 0;
    let finish!: () => void;
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    const server = http.createServer((_req, res) => {
      downloads++;
      finish = () => res.end('shared script');
      started();
    });
    const source = (await listen(server)) + '/shared.pac';
    const controller = new AbortController();
    try {
      const first = lifecycle.waitForProxyResolution(() => getPacScript(source, {}), controller.signal);
      const canceled = expect(first).rejects.toMatchObject({ code: 'ERR_CANCELED' });
      const second = getPacScript(source, {});
      const [, result] = await Promise.all([
        canceled, second, ready.then(() => { controller.abort(); finish(); })
      ]);
      expect(result).toBe('shared script');
      expect(downloads).toBe(1);
    } finally {
      controller.abort();
      await close(server);
    }
  }, 10000);

  it('preserves HTTPS trust on initial requests and redirects even with the host transport patched', async () => {
    const script = 'function FindProxyForURL() { return "DIRECT"; }';
    const secure = https.createServer({ ...proxyTestTls, requestCert: true, rejectUnauthorized: false }, (req, res) => {
      // A destination client certificate must never be sent to the PAC server.
      const socket = req.socket as import('tls').TLSSocket;
      if (socket.getPeerCertificate()?.raw) {
        res.writeHead(400);
        res.end();
      } else {
        res.end(script);
      }
    });
    const secureUrl = await listen(secure);
    const plain = http.createServer((_req, res) => {
      res.writeHead(302, { Location: secureUrl + '/proxy.pac' });
      res.end();
    });
    const plainUrl = await listen(plain);
    // Simulate the extension host's replacement transport. A network PAC
    // cache fill must use its own worker's unpatched transport instead.
    const replacement = vi.spyOn(https, 'request').mockImplementation(() => {
      throw new Error('Host HTTPS transport was used');
    });
    try {
      for (const source of [secureUrl + '/proxy.pac', plainUrl + '/redirect.pac']) {
        expect(await getPacScript(source, { rejectUnauthorized: true })).toBeUndefined();
        expect(await getPacScript(source, { rejectUnauthorized: true, ca: destinationTestTls.cert })).toBeUndefined();
        expect(await getPacScript(source, {
          rejectUnauthorized: true, ca: proxyTestTls.cert,
          cert: destinationTestTls.cert, key: destinationTestTls.key
        })).toBe(script);
        expect(await getPacScript(source, { rejectUnauthorized: false })).toBe(script);
      }
      expect(replacement).not.toHaveBeenCalled();
    } finally {
      replacement.mockRestore();
      await Promise.all([close(plain), close(secure)]);
    }
  }, 30000);

  it('retains the redirect limit and does not forward source credentials to a different origin', async () => {
    const seen: Array<string | undefined> = [];
    const destination = http.createServer((req, res) => {
      seen.push(req.headers.authorization);
      res.end('script');
    });
    const destinationUrl = await listen(destination);
    let hops = 0;
    const originAuth: Array<string | undefined> = [];
    const origin = http.createServer((req, res) => {
      if (req.url === '/cross.pac') {
        originAuth.push(req.headers.authorization);
        res.writeHead(302, { Location: destinationUrl + '/proxy.pac' });
      } else if (req.url === '/same.pac') {
        originAuth.push(req.headers.authorization);
        res.writeHead(302, { Location: '/same-target.pac' });
      } else if (req.url === '/same-target.pac') {
        originAuth.push(req.headers.authorization);
        res.end('same script');
        return;
      } else {
        hops++;
        res.writeHead(302, { Location: '/loop.pac' });
      }
      res.end();
    });
    const originUrl = await listen(origin);
    try {
      const authenticated = new URL(originUrl + '/cross.pac');
      authenticated.username = 'user';
      authenticated.password = 'secret';
      expect(await getPacScript(authenticated.href, {})).toBe('script');
      expect(seen).toEqual([undefined]);
      authenticated.pathname = '/same.pac';
      expect(await getPacScript(authenticated.href, {})).toBe('same script');
      const basic = 'Basic ' + Buffer.from('user:secret').toString('base64');
      expect(originAuth).toEqual([basic, basic, basic]);
      expect(await getPacScript(originUrl + '/loop.pac', {})).toBeUndefined();
      expect(hops).toBe(4);
    } finally {
      await Promise.all([close(origin), close(destination)]);
    }
  }, 15000);
});
