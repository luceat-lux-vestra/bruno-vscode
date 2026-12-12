import { describe, expect, it, vi } from 'vitest';
import { confirmSystemProxyReplacement, discoverWindowsProxy, discoverSystemProxy } from './system-proxy-discovery';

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

const header = 'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\n';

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
      const native = header + '    ProxyEnable    REG_DWORD    0x1\n    ProxyServer    REG_SZ    proxy:8080\n    ProxyOverride    REG_SZ    printer*;10.*';
      const read = vi.fn(async () => native);
      await expect(discoverWindowsProxy(read)).resolves.toMatchObject({
        http_proxy: 'http://proxy:8080', no_proxy: 'printer*,10.*', windowsBypass: 'wininet'
      });
      expect(read).toHaveBeenCalledTimes(1);

      vi.stubEnv('no_proxy', 'other*');
      await expect(discoverWindowsProxy(read)).resolves.toMatchObject({ no_proxy: 'other*', windowsBypass: undefined });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('recognizes active WinHTTP bypass and does not reinterpret registry NO_PROXY', async () => {
    clearProxyEnvironment();
    try {
      const direct = header + '    ProxyEnable    REG_DWORD    0x0';
      const read = vi.fn(async (command: string) => command === 'reg' ? direct :
        '    Proxy Server(s) : proxy:8080\n    Bypass List : printer*');
      await expect(discoverWindowsProxy(read)).resolves.toMatchObject({
        http_proxy: 'http://proxy:8080', no_proxy: 'printer*', windowsBypass: 'winhttp'
      });
      await expect(discoverWindowsProxy(async () => undefined)).resolves.toMatchObject({ source: 'environment', discoveryError: true });
      const fallback = vi.fn(async (command: string, args: string[]) =>
        command === 'netsh' ? 'Direct access (no proxy server)' :
        args[1].startsWith('HKLM') ? '    HTTP_PROXY    REG_SZ    proxy:8080\n    NO_PROXY    REG_SZ    printer*' : direct);
      await expect(discoverWindowsProxy(fallback)).resolves.toMatchObject({
        http_proxy: 'http://proxy:8080', no_proxy: 'printer*', windowsBypass: undefined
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
        https_proxy: 'http://secure:8443', no_proxy: 'printer*', windowsBypass: undefined
      });
      expect(read).toHaveBeenCalledTimes(4);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('preserves PAC precedence and protocol-specific manual endpoints', async () => {
    clearProxyEnvironment();
    try {
      const native = header + '    ProxyEnable    REG_DWORD    0x1\n    ProxyServer    REG_SZ    http=plain:8080;https=secure:8443\n    ProxyOverride    REG_SZ    printer*\n    AutoConfigURL    REG_SZ    http://pac.test/script';
      const read = vi.fn(async () => native);
      await expect(discoverWindowsProxy(read)).resolves.toMatchObject({
        http_proxy: 'http://plain:8080', https_proxy: 'http://secure:8443',
        pac_url: 'http://pac.test/script', pacProvider: 'wininet', windowsBypass: undefined
      });
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('confirmed PAC removal', () => {
  const candidate = { source: 'environment' };

  it('uses the recovered WinINet route instead of caching the provisional WinHTTP fallback', async () => {
    const registry = header + '    ProxyEnable    REG_DWORD    0x1\n    ProxyServer    REG_SZ    recovered.test:8080';
    const read = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce('Proxy Server(s) : fallback.test:8080')
      .mockResolvedValueOnce(registry);
    for (const key of ['http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']) {
      vi.stubEnv(key, '');
      vi.stubEnv(key.toUpperCase(), '');
    }
    try {
      const provisional = await discoverWindowsProxy(read);
      expect(provisional).toMatchObject({ http_proxy: 'http://fallback.test:8080', discoveryError: true });
      const current = await confirmSystemProxyReplacement('wininet', provisional, () => discoverWindowsProxy(read));
      expect(current).toMatchObject({ http_proxy: 'http://recovered.test:8080', windowsBypass: 'wininet' });
      expect(current).not.toHaveProperty('discoveryError');
      expect((await discoverWindowsProxy(async () => header))).not.toHaveProperty('discoveryError');
      await expect(confirmSystemProxyReplacement('wininet', provisional, () => discoverWindowsProxy(async () => 'invalid')))
        .resolves.toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('uses the verified GNOME manual route even when KDE still has a PAC', async () => {
    const read = vi.fn(async (command: string, args: string[]) => {
      if (command !== 'gsettings') {
        return '2';
      }
      if (args[2] === 'mode') {
        return "'manual'";
      }
      if (args[2] === 'host') {
        return args[1].endsWith('.http') ? "'gnome.test'" : "''";
      }

      return args[2] === 'port' ? '3128' : "['printer', 'test']";
    });
    const discover = vi.fn();
    await expect(confirmSystemProxyReplacement('linux', candidate, discover, read)).resolves.toEqual({
      http_proxy: 'http://gnome.test:3128', https_proxy: null, no_proxy: 'printer,test', source: 'linux-system'
    });
    expect(discover).not.toHaveBeenCalled();
  });

  it('checks KDE when GNOME is absent or supplies no route', async () => {
    const discover = async () => candidate;
    for (const gnome of [null, "'none'", "'manual'", "'auto'"]) {
      const read = (kde: string) => async (command: string, args: string[]) => {
        if (command === 'gsettings') {
          return gnome === null || args[2] === 'mode' ? gnome : "''";
        }

        return args.at(-1) === 'ProxyType' ? kde : 'http://kde.test/pac';
      };
      await expect(confirmSystemProxyReplacement('linux', candidate, discover, read('2'))).resolves.toBeNull();
      await expect(confirmSystemProxyReplacement('linux', candidate, discover, read('0'))).resolves.toBe(candidate);
    }
    const emptyKdePac = async (command: string, args: string[]) =>
      command === 'gsettings' ? "'none'" : args.at(-1) === 'ProxyType' ? '2' : '';
    await expect(confirmSystemProxyReplacement('linux', candidate, discover, emptyKdePac)).resolves.toBe(candidate);
    const missingSchema = async (command: string, args: string[]) =>
      command !== 'gsettings' ? '0' : args[0] === 'list-schemas' ? 'org.gnome.desktop.interface' : undefined;
    await expect(confirmSystemProxyReplacement('linux', candidate, discover, missingSchema)).resolves.toBe(candidate);
    await expect(confirmSystemProxyReplacement('linux', candidate, discover, async () => undefined)).resolves.toBeNull();
  });

  it('rejects a mixed observation when the PAC moves from KDE to GNOME', async () => {
    let moved = false;
    const read = async (command: string, args: string[]) => {
      if (command === 'kreadconfig5') {
        moved = true;

        return '0';
      }

      return args[2] === 'mode' ? (moved ? "'auto'" : "'none'") : "'http://gnome.test/pac'";
    };
    await expect(confirmSystemProxyReplacement('linux', candidate, async () => candidate, read)).resolves.toBeNull();
  });
});
