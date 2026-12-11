import { describe, expect, it } from 'vitest';
import { transformBrunoConfigAfterRead } from './transformBrunoConfig';

describe('legacy proxy migration', () => {
  it.each([0, 8080, null, undefined])('migrates legacy port %s without treating zero as an endpoint', async (port) => {
    const result = await transformBrunoConfigAfterRead({ proxy: { enabled: true, hostname: 'proxy.test', port } }, '.');
    expect(result.proxy).toMatchObject({ config: { port: port === 0 ? null : port ?? null } });
  });
});
