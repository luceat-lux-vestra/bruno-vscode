import { execFile } from 'child_process';
import type { SystemProxyConfig } from './proxy-utils';

// Isolate the OS discovery boundary so route/cache tests can use a controlled
// snapshot without stubbing the shared proxy-agent factory.
const { getSystemProxy } = require('@usebruno/requests') as {
  getSystemProxy: () => Promise<SystemProxyConfig>;
};

// null = executable proven absent; undefined = unsuccessful lookup (including timeout).
type ReadWindowsSetting = (command: string, args: string[]) => Promise<string | null | undefined>;
const readWindowsSetting: ReadWindowsSetting = (command, args) =>
  new Promise((resolve) => {
    execFile(command, args, { timeout: 1500, maxBuffer: 1024 * 1024, windowsHide: true }, (error, stdout) => {
      resolve(error ? (error.code === 'ENOENT' ? null : undefined) : stdout);
    });
  });

const normalizeBypass = (value: string): string =>
  value.split(/[,;\s]+/).filter(Boolean).map((entry) => entry.toLowerCase()).sort().join(',');

// The shared resolver uses the same windows-system source for WinINet,
// WinHTTP and registry environment fallbacks. Only enable WinINet's
// additional wildcard semantics when an active native proxy configuration
// corroborates the selected bypass list. Ambiguous snapshots must not
// silently turn a proxied request into a direct connection.
export const confirmWindowsBypass = async (
  bypass: string,
  read: ReadWindowsSetting = readWindowsSetting
): Promise<boolean> => {
  const matches = (value?: string | null): boolean =>
    !!value && normalizeBypass(value) === normalizeBypass(bypass);
  const registry = await read('reg', [
    'query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
  ]);
  if (registry) {
    const value = (name: string) => registryValue(registry, name);
    const enabled = /^(?:0x0*1|1)$/i.test(value('ProxyEnable') || '');
    if (value('AutoConfigURL') || (enabled && value('ProxyServer'))) {
      return matches(value('ProxyOverride'));
    }
  }
  const winHttp = await read('netsh', ['winhttp', 'show', 'proxy']);
  if (!winHttp || !/^\s*Proxy Server\(s\)\s*:\s*\S+/im.test(winHttp)) {
    return false;
  }

  return matches(winHttp.match(/^\s*Bypass List\s*:\s*([^\r\n]+)/im)?.[1]);
};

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

export const discoverSystemProxy = (resolve = getSystemProxy): Promise<SystemProxyConfig> => {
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
    const hasEnvironmentBypass = Object.entries(process.env).some(([key, value]) =>
      key.toLowerCase() === 'no_proxy' && Boolean(value?.trim()));
    return resolve().then(async (system) => {
      if (system.pac_url) {
        return { ...system, pacProvider: await identifyPacProvider(system) };
      }
      if (process.platform !== 'win32' || hasEnvironmentBypass ||
          !system.source?.startsWith('windows-system') || !system.no_proxy || system.pac_url) {
        return system;
      }
      return { ...system, windowsBypass: await confirmWindowsBypass(system.no_proxy) };
    });
  } finally {
    for (const [key, value] of saved) {
      process.env[key] = value;
    }
  }
};
