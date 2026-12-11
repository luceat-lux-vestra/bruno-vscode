import { execFile } from 'child_process';
import type { SystemProxyConfig } from './proxy-utils';

// Isolate the OS discovery boundary so route/cache tests can use a controlled
// snapshot without stubbing the shared proxy-agent factory.
const { getSystemProxy } = require('@usebruno/requests') as {
  getSystemProxy: () => Promise<SystemProxyConfig>;
};

type ReadWindowsSetting = (command: string, args: string[]) => Promise<string | undefined>;
const readWindowsSetting: ReadWindowsSetting = (command, args) =>
  new Promise((resolve) => {
    execFile(command, args, { timeout: 1500, maxBuffer: 1024 * 1024, windowsHide: true }, (error, stdout) => {
      resolve(error ? undefined : stdout);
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
  const matches = (value?: string): boolean =>
    !!value && normalizeBypass(value) === normalizeBypass(bypass);
  const registry = await read('reg', [
    'query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
  ]);
  if (registry) {
    const value = (name: string) => registry.match(new RegExp('^\\s*' + name + '\\s+REG_\\w+\\s+([^\\r\\n]+)', 'mi'))?.[1].trim();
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

/**
 * The shared resolver reports the same environment fallback on empty native
 * settings and lookup failures. Only explicit evidence from the active native
 * PAC provider can release a previously known PAC. Unknown output stays
 * retryable; never infer removal from a command failure or missing tool.
 */
export const confirmNoSystemPac = async (
  platform = process.platform,
  desktop = process.env.XDG_CURRENT_DESKTOP || '',
  read: ReadWindowsSetting = readWindowsSetting
): Promise<boolean> => {
  if (platform === 'win32') {
    const registry = await read('reg', [
      'query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
    ]);
    if (!registry || !/^\s*HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\s*$/im.test(registry) ||
        /^\s*AutoConfigURL\s+REG_\w+\s+\S+/im.test(registry) ||
        !/^\s*ProxyEnable\s+REG_DWORD\s+(?:0x0+|0)\s*$/im.test(registry)) {
      return false;
    }
    const winHttp = await read('netsh', ['winhttp', 'show', 'proxy']);

    return Boolean(winHttp && /Direct access \(no proxy server\)/i.test(winHttp));
  }
  if (platform === 'linux') {
    const desktops = desktop.toLowerCase().split(':');
    const gnome = desktops.includes('gnome') || desktops.includes('unity');
    const kde = desktops.includes('kde');
    if (gnome && !kde) {
      const mode = await read('gsettings', ['get', 'org.gnome.system.proxy', 'mode']);

      return mode?.trim() === "'none'";
    }
    if (kde && !gnome) {
      const mode = await read('kreadconfig5', ['--group', 'Proxy Settings', '--key', 'ProxyType']);

      return mode?.trim() === '0';
    }
  }
  // macOS returns a native snapshot even with no proxy configured. Unknown
  // platforms/desktops cannot confirm absence from an environment fallback.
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
