import { isIPv6 } from 'net';
import childProcess from 'child_process';
import { readFile, readdir } from 'fs/promises';
import { join, win32 } from 'path';
import { withLocalReadSlot } from './request-lifecycle';
import type { SystemProxyConfig } from './proxy-utils';

// Isolate the OS discovery boundary so route/cache tests can use a controlled
// snapshot without stubbing the shared proxy-agent factory.
const { getSystemProxy } = require('@usebruno/requests') as {
  getSystemProxy: () => Promise<SystemProxyConfig>;
};

// null = executable proven absent; undefined = unsuccessful lookup (including timeout).
type ReadSetting = (command: string, args: string[]) => Promise<string | null | undefined>;
const readSetting = (timeout: number): ReadSetting => (command, args) =>
  new Promise((resolve) => {
    childProcess.execFile(command, args, { timeout, maxBuffer: 1024 * 1024, windowsHide: true }, (error, stdout) => {
      resolve(error ? (error.code === 'ENOENT' ? null : undefined) : stdout);
    });
  });
const readNativeSetting = readSetting(1500);
// Match the shared Windows discovery's per-command budget.
const readWindowsCommand = readSetting(10_000);
const readWindowsProxySetting: ReadSetting = async (command, args) => {
  const root = process.env.SystemRoot;
  if (!root || !/^[a-z]:[\\/]/i.test(root)) {
    return undefined;
  }
  const executable = command === 'powershell.exe'
    ? win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', command)
    : win32.join(root, 'System32', command + '.exe');

  return readWindowsCommand(executable, args);
};

export type PacProvider = 'wininet' | 'linux' | 'macos' | 'unknown';

const registrySuffix = 'Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
const registryScopes = {
  user: { path: 'HKCU\\' + registrySuffix, header: 'HKEY_CURRENT_USER\\' + registrySuffix },
  machine: { path: 'HKLM\\' + registrySuffix, header: 'HKEY_LOCAL_MACHINE\\' + registrySuffix }
};
// A missing policy is normal; reg.exe uses the same exit code for missing
// values and other lookup failures. Read the policy with the Windows registry
// API so an access failure cannot silently select the inactive user settings.
type WindowsScope = { scope: keyof typeof registryScopes; autoDetect: boolean };
const readWindowsScope = async (read: ReadSetting): Promise<WindowsScope | undefined> => {
  // Read the effective policy and the connection flags from its matching hive.
  // A missing blob is allowed (the root AutoDetect value is checked separately).
  const script = "$ErrorActionPreference = 'Stop'; " +
    "$scope = 'user'; " +
    "$key = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SOFTWARE\\Policies\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'); " +
    "if ($null -ne $key) { try { $value = $key.GetValue('ProxySettingsPerUser'); " +
    "if ($value -eq 0 -and $null -ne $value) { $scope = 'machine' } elseif ($null -ne $value -and $value -ne 1) { throw 'Unknown proxy policy' } " +
    "} finally { $key.Dispose() } }; " +
    "$hive = if ($scope -eq 'machine') { [Microsoft.Win32.Registry]::LocalMachine } else { [Microsoft.Win32.Registry]::CurrentUser }; " +
    "$connection = $hive.OpenSubKey('SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\\Connections'); " +
    "$auto = 0; if ($null -ne $connection) { try { $blob = $connection.GetValue('DefaultConnectionSettings'); " +
    "if ($null -ne $blob) { if ($blob -isnot [byte[]] -or $blob.Length -lt 12) { throw 'Invalid proxy connection flags' }; " +
    "if (([BitConverter]::ToUInt32($blob, 8) -band 8) -ne 0) { $auto = 1 } } } finally { $connection.Dispose() } }; " +
    "'{0}:{1}' -f $scope, $auto";
  const token = (await read('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]))?.trim();
  const match = token?.match(/^(user|machine):([01])$/);

  return match ? { scope: match[1] as keyof typeof registryScopes, autoDetect: match[2] === '1' } : undefined;
};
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
// KIO stores a manual endpoint as a URL followed by a space and port.
const linuxEndpoint = (value?: string | null) => value ? normalizeProxyUrl(value.trim().replace(/ (\d+)$/, ':$1')) : null;
const normalizeBypass = (value?: string | null): string | null =>
  value?.split(/[,;\s]+/).filter(Boolean).join(',') || null;

type WindowsProxyProvider = 'wininet' | 'winhttp' | 'machine-environment' | 'user-environment';
type WindowsProxySnapshot = {
  provider?: WindowsProxyProvider;
  config?: SystemProxyConfig;
  winHttpFailed?: boolean;
  environmentFailed?: boolean;
};

const nativeProxyConfig = (server: string, bypass?: string): SystemProxyConfig => {
  let httpProxy: string | null = null;
  let httpsProxy: string | null = null;
  if (server.includes('=')) {
    for (const entry of server.split(';')) {
      const [protocol, proxy] = entry.split('=');
      if (!proxy) {
        continue;
      }
      if (protocol === 'http') {
        httpProxy = normalizeProxyUrl(proxy);
      }
      if (protocol === 'https') {
        httpsProxy = normalizeProxyUrl(proxy);
      }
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
const readWindowsProxySnapshot = async (read: ReadSetting, registry?: string): Promise<WindowsProxySnapshot> => {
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
  // dump emits replayable command syntax, unlike localized show labels.
  // Interpret only a complete, recognized proxy command; never execute it.
  const dump = await read('netsh', ['winhttp', 'dump']);
  const commands = dump?.split(/\r?\n/).map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#') && !/^(?:pushd winhttp|popd)$/i.test(line)) || [];
  const command = commands.at(-1);
  const direct = commands.length === 1 && /^reset proxy$/i.test(command || '');
  const proxy = command?.match(/^set proxy\s+(?:proxy-server\s*=\s*)?(?:"([^"]+)"|([^\s"]+))(?:\s+(?:bypass-list\s*=\s*)?(?:"([^"]*)"|([^\s"]+)))?$/i);
  if (proxy && commands.slice(0, -1).every((line) => /^reset proxy$/i.test(line))) {
    return { provider: 'winhttp', config: nativeProxyConfig(proxy[1] || proxy[2], proxy[3] ?? proxy[4]) };
  }
  // Unknown or failed reads cannot establish direct access. The router
  // will fail visibly rather than use an unrelated host-managed route.
  const winHttpFailed = !direct;
  const environmentProviders: Array<[WindowsProxyProvider, string]> = [
    ['machine-environment', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'],
    ['user-environment', 'HKCU\\Environment']
  ];
  let environmentFailed = false;
  for (const [provider, path] of environmentProviders) {
    const registry = await read('reg', ['query', path]);
    if (!registry?.trim()) {
      environmentFailed = true;
      continue;
    }
    const httpProxy = normalizeProxyUrl(registryValue(registry, 'HTTP_PROXY'));
    const httpsProxy = normalizeProxyUrl(registryValue(registry, 'HTTPS_PROXY'));
    if (httpProxy || httpsProxy) {
      return { provider, winHttpFailed, environmentFailed, config: { http_proxy: httpProxy, https_proxy: httpsProxy,
        no_proxy: normalizeBypass(registryValue(registry, 'NO_PROXY')) } };
    }
  }

  return { winHttpFailed, environmentFailed };
};

export const discoverWindowsProxy = async (read: ReadSetting = readWindowsProxySetting): Promise<SystemProxyConfig> => {
  // Capture the process overrides before the first await, just as the shared resolver does.
  const { http_proxy, HTTP_PROXY, https_proxy, HTTPS_PROXY, all_proxy, ALL_PROXY, no_proxy, NO_PROXY } = process.env;
  const environment = {
    http_proxy: normalizeProxyUrl(http_proxy || HTTP_PROXY || all_proxy || ALL_PROXY),
    https_proxy: normalizeProxyUrl(https_proxy || HTTPS_PROXY || all_proxy || ALL_PROXY),
    no_proxy: normalizeBypass(no_proxy || NO_PROXY)
  };
  const scope = await readWindowsScope(read);
  if (!scope) {
    return { ...environment, source: 'environment', discoveryError: true, winInetVerified: false };
  }
  const location = registryScopes[scope.scope];
  const registry = await read('reg', ['query', location.path]);
  const confirmedScope = await readWindowsScope(read);
  if (!confirmedScope || scope.scope !== confirmedScope.scope || scope.autoDetect !== confirmedScope.autoDetect) {
    return { ...environment, source: 'environment', discoveryError: true, winInetVerified: false };
  }
  const validRegistry = registry && registry.split(/\r?\n/).some((line) => line.trim().toLowerCase() === location.header.toLowerCase());
  if (validRegistry && (scope.autoDetect || /^(?:0x0*1|1)$/i.test(registryValue(registry, 'AutoDetect') || ''))) {
    // Only the host can preserve WPAD precedence and the explicit PAC
    // fallback when both are enabled. Retain the configured PAC for display
    // and policy tracking, but do not evaluate it ahead of auto-detection.
    const pac = registryValue(registry, 'AutoConfigURL');
    return { source: 'windows-system', windowsAutoDetect: true, winInetVerified: true,
      ...(pac && { pac_url: pac, pacProvider: 'wininet' as const }) };
  }
  const { provider, config, winHttpFailed, environmentFailed } = await readWindowsProxySnapshot(read, validRegistry ? registry : undefined);
  // WinHTTP failures affect display and cache freshness, but a valid
  // WinINet read still proves removal of its AutoConfigURL.
  const status = !validRegistry ? { discoveryError: true, winInetVerified: false }
    : winHttpFailed ? { discoveryError: true, winInetVerified: true, winHttpVerified: false }
      : environmentFailed ? { discoveryError: true, winInetVerified: true } : {};
  if (!config) {
    return { ...environment, ...status, source: 'environment', ...(!status.discoveryError && { confirmedNoProxy: true }) };
  }
  const native = provider === 'wininet' || provider === 'winhttp';

  return {
    http_proxy: environment.http_proxy || config.http_proxy,
    https_proxy: environment.https_proxy || config.https_proxy,
    no_proxy: environment.no_proxy || config.no_proxy,
    pac_url: config.pac_url || null,
    source: environment.http_proxy || environment.https_proxy ? 'windows-system + environment' : 'windows-system',
    ...status,
    windowsBypass: native && !environment.no_proxy && !config.pac_url ? provider : undefined,
    ...(config.pac_url && { pacProvider: 'wininet' as const })
  };
};

// Neither desktop exposes an atomic multi-key read here. Confirm the
// complete manual route, including its bypass list, before retiring a PAC.
const confirmManualSettings = async (read: () => Promise<Array<string | null | undefined>>): Promise<string[] | null> => {
  const initial = await read();
  if (!initial.every((value): value is string => typeof value === 'string')) {
    return null;
  }
  const confirmed = await read();

  return initial.every((value, index) => value === confirmed[index]) ? initial : null;
};

// null means a PAC is still configured or its removal could not be verified.
// An empty config allows the next provider to participate.
const readGnomeReplacement = async (read: ReadSetting, linuxDetected: boolean): Promise<SystemProxyConfig | null> => {
  const schema = 'org.gnome.system.proxy';
  const get = (key: string, group = schema) => read('gsettings', ['get', group, key]);
  const rawMode = await get('mode');
  if (rawMode === null) {
    return {};
  }
  const mode = rawMode?.trim();
  if (mode === undefined) {
    const schemas = await read('gsettings', ['list-schemas']);

    return schemas === null || (typeof schemas === 'string' && !schemas.split(/\r?\n/).includes(schema)) ? {} : null;
  }
  if (mode === "'none'") {
    return {};
  }
  if (mode === "'auto'") {
    const url = await get('autoconfig-url');

    return typeof url === 'string' && /^'\s*'$/.test(url.trim()) && (await get('mode'))?.trim() === mode ? {} : null;
  }
  if (mode !== "'manual'") {
    return null;
  }
  // Read the replacement itself. An earlier linux-system result may be from KDE.
  const confirmed = await confirmManualSettings(() => Promise.all([
    get('host', schema + '.http'), get('port', schema + '.http'),
    get('host', schema + '.https'), get('port', schema + '.https'), get('ignore-hosts')
  ]));
  if (!confirmed || (await get('mode'))?.trim() !== mode) {
    return null;
  }
  const [httpHost, httpPort, httpsHost, httpsPort, bypass] = confirmed;
  const endpoint = (host: string, port: string) => {
    const name = host.trim().replace(/^'|'$/g, '');

    return name && port.trim() ? normalizeProxyUrl((isIPv6(name) ? '[' + name + ']' : name) + ':' + port.trim()) : null;
  };
  const http_proxy = endpoint(httpHost, httpPort);
  const https_proxy = endpoint(httpsHost, httpsPort);

  // Strip only the outer GSettings array. IPv6 entries use brackets to
  // distinguish a port suffix from the last part of the address.
  const entries = bypass.trim().replace(/^@as\s+/, '').replace(/^\[|\]$/g, '').replace(/'/g, '');

  // The shared Linux resolver accepts an empty manual GNOME snapshot.
  // An environment-only fallback did not confirm the desktop provider.
  return http_proxy || https_proxy || linuxDetected
    ? { http_proxy, https_proxy, no_proxy: normalizeBypass(entries), source: 'linux-system' }
    : {};
};

const readKdeReplacementMode = async (read: ReadSetting): Promise<string | undefined> => {
  const args = ['--group', 'Proxy Settings', '--key'];
  const getMode = () => read('kreadconfig5', ['--default', '0', ...args, 'ProxyType']);
  const mode = await getMode();
  if (mode === null) {
    return 'absent';
  }
  if (mode && ['0', '1', '4'].includes(mode.trim())) {
    return mode.trim();
  }
  if (mode?.trim() === '2') {
    const url = await read('kreadconfig5', [...args, 'Proxy Config Script']);

    if (typeof url === 'string' && url.trim() === '' && (await getMode())?.trim() === '2') {
      return '2';
    }
  }

  return undefined;
};

// The shared Linux resolver uses the same source label for desktop settings,
// /etc/environment and systemd drop-ins. Independently read only the
// non-desktop providers when confirming a replacement after PAC removal.
export const parseLinuxFallback = (content: string): SystemProxyConfig | null => {
  const variables: Record<string, string> = {};
  const assign = (key: string, value: string) => {
    const name = key.toLowerCase();
    if (['http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'].includes(name)) {
      variables[name] = value.trim().replace(/^["']|["']$/g, '');
    }
  };
  for (const line of content.split(/\r?\n/)) {
    const directive = line.trim().match(/^(?:Default)?Environment\s*=\s*(.+)$/i);
    if (directive) {
      for (const match of directive[1].matchAll(/([A-Z_]+)=(?:"([^"]*)"|'([^']*)'|(\S+))/gi)) {
        assign(match[1], match[2] ?? match[3] ?? match[4]);
      }
    } else {
      const match = line.trim().match(/^(?:export\s+)?([A-Z_]+)\s*=\s*(.+)$/i);
      if (match) {
        assign(match[1], match[2]);
      }
    }
  }
  const http_proxy = linuxEndpoint(variables.http_proxy || variables.all_proxy);
  const https_proxy = linuxEndpoint(variables.https_proxy || variables.all_proxy);

  return http_proxy || https_proxy ? { source: 'linux-system', http_proxy, https_proxy,
    no_proxy: normalizeBypass(variables.no_proxy) } : null;
};

const readLinuxFallback = async (): Promise<SystemProxyConfig | null> => withLocalReadSlot(async () => {
  const readOptional = async (path: string) => {
    try {
      return await readFile(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
      return '';
    }
  };
  const environment = parseLinuxFallback(await readOptional('/etc/environment'));
  if (environment) {
    return environment;
  }
  const directory = '/etc/systemd/system.conf.d';
  let files: string[];
  try {
    files = await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
    return null;
  }
  let content = '';
  for (const file of files.filter((name) => name.endsWith('.conf'))) {
    content += await readOptional(join(directory, file)) + '\n';
  }

  return parseLinuxFallback(content);
});

export const confirmSystemProxyReplacement = async (
  provider: PacProvider, candidate: SystemProxyConfig, rediscover: () => Promise<SystemProxyConfig>,
  read: ReadSetting = readNativeSetting,
  readFallback: () => Promise<SystemProxyConfig | null> = readLinuxFallback
): Promise<SystemProxyConfig | null> => {
  if (provider === 'wininet') {
    // A successful discovery already checked AutoConfigURL in the same
    // registry read as the route. Retry a failed read once, using its route.
    const unverified = (config: SystemProxyConfig) => config.discoveryError && !config.winInetVerified;
    const current = unverified(candidate) ? await rediscover() : candidate;

    return unverified(current) ? null : current;
  }
  if (provider !== 'linux') {
    return provider === 'macos' && candidate.source?.startsWith('macos-system') ? candidate : null;
  }
  const before = await readGnomeReplacement(read, candidate.source?.startsWith('linux-system') === true);
  if (!before || before.source) {
    return before;
  }
  // Read the replacement after the mode check, including when a formerly
  // empty KDE configuration has just switched to manual.
  const kdeMode = await readKdeReplacementMode(read);
  const get = (key: string) => read('kreadconfig5', ['--default', '', '--group', 'Proxy Settings', '--key', key]);
  const readManual = () => Promise.all([get('httpProxy'), get('httpsProxy'), get('NoProxyFor'), get('ReversedException')]);
  const manual = kdeMode === '1' ? await readManual() : undefined;
  const kdeUnchanged = async (): Promise<boolean> => {
    if (manual) {
      const confirmed = await readManual();
      if (!manual.every((value, index) => typeof value === 'string' && value === confirmed[index])) {
        return false;
      }
    }

    return !!kdeMode && kdeMode === await readKdeReplacementMode(read);
  };
  // The shared resolver captures and overlays process variables before
  // discovery. Compare the independently verified fallback on that basis.
  const { http_proxy, HTTP_PROXY, https_proxy, HTTPS_PROXY, all_proxy, ALL_PROXY, no_proxy, NO_PROXY } = process.env;
  const override = {
    http: normalizeProxyUrl([http_proxy, HTTP_PROXY, all_proxy, ALL_PROXY].map((value) => value?.trim()).find(Boolean)),
    https: normalizeProxyUrl([https_proxy, HTTPS_PROXY, all_proxy, ALL_PROXY].map((value) => value?.trim()).find(Boolean)),
    bypass: [no_proxy, NO_PROXY].map(normalizeBypass).find(Boolean)
  };
  const replacement: SystemProxyConfig = manual ? { source: 'linux-system' } : await rediscover();
  if (replacement.pac_url) {
    return replacement;
  }
  // Neither desktop offers an atomic cross-provider snapshot. Check two
  // overlapping intervals, rejecting changes in either direction.
  const after = await readGnomeReplacement(read, replacement.source?.startsWith('linux-system') === true);
  if (!after || after.source) {
    return after;
  }
  if (!manual && replacement.source?.startsWith('linux-system')) {
    // A nonmanual desktop cannot authenticate a desktop endpoint. Accept
    // only a matching independently read environment-file/systemd route.
    const fallback = await readFallback();
    if (!fallback || linuxEndpoint(replacement.http_proxy) !== (override.http || fallback.http_proxy) ||
        linuxEndpoint(replacement.https_proxy) !== (override.https || fallback.https_proxy) ||
        normalizeBypass(replacement.no_proxy) !== (override.bypass || fallback.no_proxy)) {
      return null;
    }
  }

  if (!await kdeUnchanged()) {
    return null;
  }
  const finalGnome = await readGnomeReplacement(read, replacement.source?.startsWith('linux-system') === true);
  if (!finalGnome || finalGnome.source) {
    return finalGnome;
  }
  if (!await kdeUnchanged()) {
    return null;
  }
  if (!manual) {
    return replacement;
  }
  const [http, https, bypass, reversed] = manual;
  const flag = reversed?.trim().toLowerCase();
  if (flag === undefined || !['', '0', 'false', 'no', 'off', '1', 'true', 'yes', 'on'].includes(flag)) {
    return null;
  }

  return {
    source: 'linux-system',
    http_proxy: linuxEndpoint(http),
    https_proxy: linuxEndpoint(https),
    no_proxy: normalizeBypass(bypass),
    ...(['1', 'true', 'yes', 'on'].includes(flag) && { reversedBypass: true })
  };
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

    return resolve().then((system) => {
      if (system.pac_url) {
        const pacProvider: PacProvider = platform === 'linux' && system.source?.startsWith('linux-system') ? 'linux'
          : platform === 'darwin' && system.source?.startsWith('macos-system') ? 'macos' : 'unknown';

        return { ...system, pacProvider };
      }

      if (platform === 'linux' && system.source?.startsWith('linux-system')) {
        return { ...system, http_proxy: linuxEndpoint(system.http_proxy), https_proxy: linuxEndpoint(system.https_proxy) };
      }

      // The pinned macOS resolver reports macos-system even for an empty
      // successful scutil result. Only its failure path returns environment.
      return platform === 'darwin' && system.source === 'environment' ? { ...system, discoveryError: true } : system;
    });
  } finally {
    for (const [key, value] of saved) {
      process.env[key] = value;
    }
  }
};
