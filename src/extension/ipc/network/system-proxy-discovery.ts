import { execFile } from 'child_process';
import type { SystemProxyConfig } from './proxy-utils';

// Isolate the OS discovery boundary so route/cache tests can use a controlled
// snapshot without stubbing the shared proxy-agent factory.
const { getSystemProxy } = require('@usebruno/requests') as {
  getSystemProxy: () => Promise<SystemProxyConfig>;
};

// null = executable proven absent; undefined = unsuccessful lookup (including timeout).
type ReadWindowsSetting = (command: string, args: string[]) => Promise<string | null | undefined>;
const readSetting = (timeout: number): ReadWindowsSetting => (command, args) =>
  new Promise((resolve) => {
    execFile(command, args, { timeout, maxBuffer: 1024 * 1024, windowsHide: true }, (error, stdout) => {
      resolve(error ? (error.code === 'ENOENT' ? null : undefined) : stdout);
    });
  });
const readWindowsSetting = readSetting(1500);
// Match the shared Windows discovery's per-command budget.
const readWindowsProxySetting = readSetting(10_000);

export type PacProvider = 'wininet' | 'gnome' | 'kde' | 'gnome+kde' | 'macos' | 'unknown';

const registryPath = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
const registryHeader = /^HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings$/i;
const registryValue = (output: string, name: string): string | undefined => {
  const pattern = new RegExp('^[ \\t]*' + name + '[ \\t]+REG_\\w+(?:[ \\t]+([^\\r\\n]*))?$', 'i');
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(pattern);
    if (match) {
      return (match[1] || '').trim();
    }
  }

  return undefined;
};

const normalizeProxyUrl = (proxy?: string | null): string | null =>
  proxy ? (/^[a-z][a-z0-9+.-]*:\/\//i.test(proxy) ? proxy : 'http://' + proxy) : null;
const normalizeBypass = (value?: string | null): string | null =>
  value?.split(/[,;\s]+/).filter(Boolean).join(',') || null;

type WindowsProxyProvider = 'wininet' | 'winhttp' | 'machine-environment' | 'user-environment';
type WindowsProxySnapshot = { provider: WindowsProxyProvider; config: SystemProxyConfig };

const nativeProxyConfig = (server: string, bypass?: string): SystemProxyConfig => {
  let httpProxy: string | null = null;
  let httpsProxy: string | null = null;
  if (server.includes('=')) {
    for (const entry of server.split(';')) {
      const [protocol, proxy] = entry.split('=');
      if (!proxy) continue;
      if (protocol === 'http') httpProxy = normalizeProxyUrl(proxy);
      if (protocol === 'https') httpsProxy = normalizeProxyUrl(proxy);
    }
  } else {
    httpProxy = httpsProxy = normalizeProxyUrl(server);
  }

  return { http_proxy: httpProxy, https_proxy: httpsProxy,
    no_proxy: bypass === '(none)' ? null : normalizeBypass(bypass) };
};

// The shared resolver collapses all four providers into windows-system.
// Select the endpoint and bypass grammar from the same read instead of
// re-reading another provider and comparing only its bypass text.
const readWindowsProxySnapshot = async (read: ReadWindowsSetting): Promise<WindowsProxySnapshot | undefined> => {
  const registry = await read('reg', ['query', registryPath]);
  if (registry) {
    const value = (name: string) => registryValue(registry, name);
    const enabled = /^(?:0x0*1|1)$/i.test(value('ProxyEnable') || '');
    const server = value('ProxyServer');
    const pac = value('AutoConfigURL');
    if (pac || (enabled && server)) {
      const config = enabled && server ? nativeProxyConfig(server, value('ProxyOverride'))
        : { http_proxy: null, https_proxy: null, no_proxy: null };

      return { provider: 'wininet', config: { ...config, pac_url: pac || null } };
    }
  }
  const winHttp = await read('netsh', ['winhttp', 'show', 'proxy']);
  if (winHttp && !winHttp.includes('Direct access (no proxy server)')) {
    const server = winHttp.match(/^[ \t]*Proxy Server\(s\)[ \t]*:[ \t]*([^\r\n]+)/im)?.[1]?.trim();
    if (server) {
      const bypass = winHttp.match(/^[ \t]*Bypass List[ \t]*:[ \t]*([^\r\n]+)/im)?.[1]?.trim();

      return { provider: 'winhttp', config: nativeProxyConfig(server, bypass) };
    }
  }
  const environmentProviders: Array<[WindowsProxyProvider, string]> = [
    ['machine-environment', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'],
    ['user-environment', 'HKCU\\Environment']
  ];
  for (const [provider, path] of environmentProviders) {
    const registry = await read('reg', ['query', path]);
    if (!registry) continue;
    const httpProxy = normalizeProxyUrl(registryValue(registry, 'HTTP_PROXY'));
    const httpsProxy = normalizeProxyUrl(registryValue(registry, 'HTTPS_PROXY'));
    if (httpProxy || httpsProxy) {
      return { provider, config: { http_proxy: httpProxy, https_proxy: httpsProxy,
        no_proxy: normalizeBypass(registryValue(registry, 'NO_PROXY')) } };
    }
  }

  return undefined;
};

export const discoverWindowsProxy = async (read: ReadWindowsSetting = readWindowsProxySetting): Promise<SystemProxyConfig> => {
  // Capture the process overrides before the first await, just as the shared resolver does.
  const { http_proxy, HTTP_PROXY, https_proxy, HTTPS_PROXY, all_proxy, ALL_PROXY, no_proxy, NO_PROXY } = process.env;
  const environment = {
    http_proxy: normalizeProxyUrl(http_proxy || HTTP_PROXY || all_proxy || ALL_PROXY),
    https_proxy: normalizeProxyUrl(https_proxy || HTTPS_PROXY || all_proxy || ALL_PROXY),
    no_proxy: normalizeBypass(no_proxy || NO_PROXY)
  };
  const snapshot = await readWindowsProxySnapshot(read);
  if (!snapshot) {
    return { ...environment, source: 'environment' };
  }
  const { provider, config } = snapshot;
  const native = provider === 'wininet' || provider === 'winhttp';

  return {
    http_proxy: environment.http_proxy || config.http_proxy,
    https_proxy: environment.https_proxy || config.https_proxy,
    no_proxy: environment.no_proxy || config.no_proxy,
    pac_url: config.pac_url || null,
    source: environment.http_proxy || environment.https_proxy ? 'windows-system + environment' : 'windows-system',
    windowsBypass: native && !environment.no_proxy && !config.pac_url && Boolean(config.no_proxy),
    ...(config.pac_url && { pacProvider: 'wininet' as const })
  };
};

/** Corroborate Linux PAC provenance against the pinned resolver's provider order. */
export const identifyPacProvider = async (
  snapshot: SystemProxyConfig, read: ReadWindowsSetting = readWindowsSetting
): Promise<PacProvider> => {
  if (snapshot.source?.startsWith('windows-system')) {
    // WinINet is the only PAC URL provider in the pinned Windows resolver.
    return 'wininet';
  }
  if (snapshot.source?.startsWith('macos-system')) {
    return 'macos';
  }
  if (snapshot.source?.startsWith('linux-system') && snapshot.pac_url) {
    const [gnomeMode, gnome, kdeMode, kde] = await Promise.all([
      read('gsettings', ['get', 'org.gnome.system.proxy', 'mode']),
      read('gsettings', ['get', 'org.gnome.system.proxy', 'autoconfig-url']),
      read('kreadconfig5', ['--default', '0', '--group', 'Proxy Settings', '--key', 'ProxyType']),
      read('kreadconfig5', ['--group', 'Proxy Settings', '--key', 'Proxy Config Script'])
    ]);
    const matchesGnome = gnomeMode?.trim() === "'auto'" && gnome?.trim().replace(/^'|'$/g, '') === snapshot.pac_url;
    const matchesKde = kdeMode?.trim() === '2' && kde?.trim() === snapshot.pac_url;
    // A missing executable rules a provider out. An unsuccessful read
    // does not. GNOME takes precedence in the shared resolver; KDE is only
    // certain when GNOME is confirmed inactive or absent.
    if (matchesGnome && (kdeMode === null || ['0', '1', '4'].includes(kdeMode?.trim() || ''))) {
      return 'gnome';
    }
    if (matchesKde && (gnomeMode === null || gnomeMode?.trim() === "'none'" || gnomeMode?.trim() === "'manual'")) {
      return 'kde';
    }
    return 'gnome+kde';
  }

  return 'unknown';
};

/** Prove that the provider of the previous PAC no longer supplies a PAC.
 * A failed command or ambiguous provider is not evidence of removal.
 * WinHTTP supplies manual proxies only in the pinned resolver, so its
 * localized text is not needed to verify removal of a WinINet PAC.
 */
export const confirmNoSystemPac = async (
  provider: PacProvider,
  read: ReadWindowsSetting = readWindowsSetting
): Promise<boolean> => {
  if (provider === 'wininet') {
    const registry = await read('reg', ['query', registryPath]);
    if (!registry || !registry.split(/\r?\n/).some((line) => registryHeader.test(line.trim()))) {
      return false;
    }

    return !registryValue(registry, 'AutoConfigURL');
  }
  if (provider === 'gnome+kde') {
    const results = await Promise.all([confirmNoSystemPac('gnome', read), confirmNoSystemPac('kde', read)]);
    return results.every(Boolean);
  }
  if (provider === 'gnome') {
    const mode = await read('gsettings', ['get', 'org.gnome.system.proxy', 'mode']);
    if (mode === null) {
      return true;
    }
    if (mode === undefined) {
      const schemas = await read('gsettings', ['list-schemas']);
      return typeof schemas === 'string' && !schemas.split(/\r?\n/).some((schema) => schema.trim() === 'org.gnome.system.proxy');
    }
    if (mode?.trim() === "'auto'") {
      const url = await read('gsettings', ['get', 'org.gnome.system.proxy', 'autoconfig-url']);
      return typeof url === 'string' && /^'\s*'$/.test(url.trim());
    }

    return mode?.trim() === "'none'" || mode?.trim() === "'manual'";
  }
  if (provider === 'kde') {
    const mode = await read('kreadconfig5', ['--default', '0', '--group', 'Proxy Settings', '--key', 'ProxyType']);

    if (mode === null) {
      return true;
    }
    if (mode?.trim() === '2') {
      const url = await read('kreadconfig5', ['--group', 'Proxy Settings', '--key', 'Proxy Config Script']);
      return typeof url === 'string' && url.trim() === '';
    }

    return ['0', '1', '4'].includes(mode?.trim() || '');
  }

  return false;
};

export const discoverSystemProxy = (resolve = getSystemProxy, platform = process.platform): Promise<SystemProxyConfig> => {
  const saved = new Map<string, string>();
  try {
    for (const key of Object.keys(process.env)) {
      const name = key.toLowerCase();
      if (!['http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'].includes(name)) {
        continue;
      }
      const value = process.env[key];
      if (value === undefined) {
        continue;
      }
      const normalized = name === 'no_proxy' ? value.split(/[,;\s]+/).filter(Boolean).join(',') : value.trim();
      if (normalized !== value) {
        saved.set(key, value);
        process.env[key] = normalized;
      }
    }
    // @usebruno/requests 0.23.0 captures its environment before the first await.
    // Restore synchronously: never hold altered environment across OS discovery.
    if (platform === 'win32') {
      return discoverWindowsProxy();
    }

    return resolve().then(async (system) => {
      if (system.pac_url) {
        return { ...system, pacProvider: await identifyPacProvider(system) };
      }

      return system;
    });
  } finally {
    for (const [key, value] of saved) {
      process.env[key] = value;
    }
  }
};
