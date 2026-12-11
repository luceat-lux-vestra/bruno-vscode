import { describe, expect, it, vi } from 'vitest';
import { confirmNoSystemPac, confirmWindowsBypass, discoverSystemProxy, identifyPacProvider } from './system-proxy-discovery';

describe('system proxy discovery environment boundary', () => {
  it('normalizes blank overrides only during the synchronous shared capture', async () => {
    vi.stubEnv('http_proxy', '  ');
    vi.stubEnv('no_proxy', ', ; ');
    try {
      const result = discoverSystemProxy(async () => {
        expect(process.env.http_proxy).toBe('');
        expect(process.env.no_proxy).toBe('');
        return { http_proxy: 'http://os-proxy.test:8080' };
      });
      expect(process.env.http_proxy).toBe('  ');
      expect(process.env.no_proxy).toBe(', ; ');
      await expect(result).resolves.toEqual({ http_proxy: 'http://os-proxy.test:8080' });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('Windows bypass provenance', () => {
  it('confirms active WinINet overrides without interpreting registry NO_PROXY as native rules', async () => {
    const native = '    ProxyEnable    REG_DWORD    0x1\n    ProxyServer    REG_SZ    proxy:8080\n    ProxyOverride    REG_SZ    printer*;10.*';
    const read = vi.fn(async () => native);
    await expect(confirmWindowsBypass('10.*,printer*', read)).resolves.toBe(true);
    await expect(confirmWindowsBypass('other*', read)).resolves.toBe(false);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('recognizes an active WinHTTP bypass but rejects ambiguous environment-only values', async () => {
    const direct = '    ProxyEnable    REG_DWORD    0x0';
    const read = vi.fn(async (command: string) => command === 'reg' ? direct :
      '    Proxy Server(s) : proxy:8080\n    Bypass List : printer*');
    await expect(confirmWindowsBypass('printer*', read)).resolves.toBe(true);
    await expect(confirmWindowsBypass('other*', read)).resolves.toBe(false);
    await expect(confirmWindowsBypass('printer*', async () => undefined)).resolves.toBe(false);
  });
});

describe('confirmed PAC removal', () => {
  it('confirms only the WinINet PAC setting, independently of localized WinHTTP output', async () => {
    const header = 'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
    const disabled = header + '\n    AutoConfigURL    REG_SZ    \n    ProxyEnable    REG_DWORD    0x0';
    await expect(confirmNoSystemPac('wininet', async () => disabled)).resolves.toBe(true);
    await expect(confirmNoSystemPac('wininet', async () => header + '\n    AutoConfigURL    REG_SZ    http://example.test/pac')).resolves.toBe(false);
    await expect(confirmNoSystemPac('wininet', async () => undefined)).resolves.toBe(false);
    await expect(confirmNoSystemPac('wininet', async () => 'unrecognized output')).resolves.toBe(false);
  });

  it('confirms the known Linux provider without relying on desktop environment variables', async () => {
    const source = { source: 'linux-system', pac_url: 'http://example.test/pac' };
    await expect(identifyPacProvider(source, async (command, args) =>
      command === 'gsettings' ? (args.at(-1) === 'mode' ? "'auto'" : "'http://example.test/pac'") : null)).resolves.toBe('gnome');
    await expect(identifyPacProvider(source, async (command, args) =>
      command === 'kreadconfig5' ? (args.at(-1) === 'ProxyType' ? '2' : 'http://example.test/pac') : null)).resolves.toBe('kde');
    await expect(identifyPacProvider(source, async (command, args) =>
      command === 'kreadconfig5' ? (args.at(-1) === 'ProxyType' ? '2' : 'http://example.test/pac') : undefined)).resolves.toBe('gnome+kde');
    await expect(identifyPacProvider(source, async () => undefined)).resolves.toBe('gnome+kde');
    await expect(confirmNoSystemPac('gnome+kde', async (command) => command === 'gsettings' ? null : '0')).resolves.toBe(true);
    await expect(confirmNoSystemPac('gnome', async () => "'none'")).resolves.toBe(true);
    await expect(confirmNoSystemPac('kde', async () => '0')).resolves.toBe(true);
    await expect(confirmNoSystemPac('gnome', async () => "'auto'")).resolves.toBe(false);
    await expect(confirmNoSystemPac('gnome', async () => undefined)).resolves.toBe(false);
    await expect(confirmNoSystemPac('gnome', async (_command, args) => args[0] === 'list-schemas' ? 'org.gnome.desktop.interface\n' : undefined)).resolves.toBe(true);
    await expect(confirmNoSystemPac('gnome', async (_command, args) => args[0] === 'list-schemas' ? 'org.gnome.system.proxy\n' : undefined)).resolves.toBe(false);
    await expect(confirmNoSystemPac('unknown', async () => "'none'")).resolves.toBe(false);
    await expect(confirmNoSystemPac('gnome', async (_command, args) => args.at(-1) === 'mode' ? "'auto'" : "''")).resolves.toBe(true);
    await expect(confirmNoSystemPac('gnome', async (_command, args) => args.at(-1) === 'mode' ? "'auto'" : "'   '")).resolves.toBe(true);
    await expect(confirmNoSystemPac('gnome', async (_command, args) => args.at(-1) === 'mode' ? "'auto'" : "'  http://example.test/pac  '")).resolves.toBe(false);
    await expect(confirmNoSystemPac('kde', async (_command, args) => args.at(-1) === 'ProxyType' ? '2' : '')).resolves.toBe(true);
    await expect(confirmNoSystemPac('gnome+kde', async (command) => command === 'gsettings' ? "'none'" : '0')).resolves.toBe(true);
    await expect(confirmNoSystemPac('gnome+kde', async (command) => command === 'gsettings' ? "'none'" : undefined)).resolves.toBe(false);
    await expect(identifyPacProvider(source, async (command, args) => command === 'gsettings' ? (args.at(-1) === 'mode' ? "'auto'" : "'http://example.test/pac'") : (args.at(-1) === 'ProxyType' ? '2' : 'http://example.test/pac'))).resolves.toBe('gnome+kde');
  });
});
