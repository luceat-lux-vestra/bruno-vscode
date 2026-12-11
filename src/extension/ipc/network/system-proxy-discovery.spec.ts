import { describe, expect, it, vi } from 'vitest';
import { confirmNoSystemPac, discoverWindowsProxy, discoverSystemProxy, identifyPacProvider } from './system-proxy-discovery';

describe('system proxy discovery environment boundary', () => {
  it('normalizes blank overrides only during the synchronous shared capture', async () => {
    vi.stubEnv('http_proxy', '  ');
    vi.stubEnv('no_proxy', ', ; ');
    try {
      const result = discoverSystemProxy(async () => {
        expect(process.env.http_proxy).toBe('');
        expect(process.env.no_proxy).toBe('');
        return { http_proxy: 'http://os-proxy.test:8080' };
      }, 'linux');
      expect(process.env.http_proxy).toBe('  ');
      expect(process.env.no_proxy).toBe(', ; ');
      await expect(result).resolves.toEqual({ http_proxy: 'http://os-proxy.test:8080' });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('Windows bypass provenance', () => {
  const clearProxyEnvironment = () => {
    for (const name of ['http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']) {
      vi.stubEnv(name, '');
      if (process.platform !== 'win32') vi.stubEnv(name.toUpperCase(), '');
    }
  };

  it('selects active WinINet overrides from the same read as the endpoint', async () => {
    clearProxyEnvironment();
    try {
      const native = '    ProxyEnable    REG_DWORD    0x1\n    ProxyServer    REG_SZ    proxy:8080\n    ProxyOverride    REG_SZ    printer*;10.*';
      const read = vi.fn(async () => native);
      await expect(discoverWindowsProxy(read)).resolves.toMatchObject({
        http_proxy: 'http://proxy:8080', no_proxy: 'printer*,10.*', windowsBypass: true
      });
      expect(read).toHaveBeenCalledTimes(1);

      vi.stubEnv('no_proxy', 'other*');
      await expect(discoverWindowsProxy(read)).resolves.toMatchObject({ no_proxy: 'other*', windowsBypass: false });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('recognizes active WinHTTP bypass and does not reinterpret registry NO_PROXY', async () => {
    clearProxyEnvironment();
    try {
      const direct = '    ProxyEnable    REG_DWORD    0x0';
      const read = vi.fn(async (command: string) => command === 'reg' ? direct :
        '    Proxy Server(s) : proxy:8080\n    Bypass List : printer*');
      await expect(discoverWindowsProxy(read)).resolves.toMatchObject({
        http_proxy: 'http://proxy:8080', no_proxy: 'printer*', windowsBypass: true
      });
      await expect(discoverWindowsProxy(async () => undefined)).resolves.toMatchObject({ source: 'environment' });
      const fallback = vi.fn(async (command: string, args: string[]) =>
        command === 'netsh' ? 'Direct access (no proxy server)' :
        args[1].startsWith('HKLM') ? '    HTTP_PROXY    REG_SZ    proxy:8080\n    NO_PROXY    REG_SZ    printer*' : direct);
      await expect(discoverWindowsProxy(fallback)).resolves.toMatchObject({
        http_proxy: 'http://proxy:8080', no_proxy: 'printer*', windowsBypass: false
      });
      expect(fallback).toHaveBeenCalledTimes(3);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('does not re-read native settings after selecting a registry environment provider', async () => {
    clearProxyEnvironment();
    try {
      const read = vi.fn<(command: string, args: string[]) => Promise<string | undefined>>()
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce('Direct access (no proxy server)')
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce('    HTTPS_PROXY    REG_SZ    secure:8443\n    NO_PROXY    REG_SZ    printer*')
        .mockResolvedValue('    ProxyEnable    REG_DWORD    0x1\n    ProxyServer    REG_SZ    secure:8443\n    ProxyOverride    REG_SZ    printer*');
      await expect(discoverWindowsProxy(read)).resolves.toMatchObject({
        https_proxy: 'http://secure:8443', no_proxy: 'printer*', windowsBypass: false
      });
      expect(read).toHaveBeenCalledTimes(4);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('preserves PAC precedence and protocol-specific manual endpoints', async () => {
    clearProxyEnvironment();
    try {
      const native = '    ProxyEnable    REG_DWORD    0x1\n    ProxyServer    REG_SZ    http=plain:8080;https=secure:8443\n    ProxyOverride    REG_SZ    printer*\n    AutoConfigURL    REG_SZ    http://pac.test/script';
      const read = vi.fn(async () => native);
      await expect(discoverWindowsProxy(read)).resolves.toMatchObject({
        http_proxy: 'http://plain:8080', https_proxy: 'http://secure:8443',
        pac_url: 'http://pac.test/script', pacProvider: 'wininet', windowsBypass: false
      });
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
    }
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
