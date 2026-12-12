import type { SystemProxyEnvVariables } from '@bruno-types/app/preferences';
import { isValidSystemEndpoint, type SystemProxyConfig } from './network/proxy-utils';

/** Display only protocol and endpoint, never credentials or URL parameters. */
const displayEndpoint = (value?: string | null): string | undefined => {
  if (!value?.trim()) {
    return undefined;
  }
  const input = value.trim();
  if (!isValidSystemEndpoint(input)) {
    // Do not disclose the raw setting, which may contain credentials.
    return 'Invalid proxy configuration';
  }
  const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(input) ? input : 'http://' + input);

  return url.protocol + '//' + url.host;
};

export const toSystemProxyDisplay = (config: SystemProxyConfig): SystemProxyEnvVariables => ({
  http_proxy: displayEndpoint(config.http_proxy),
  https_proxy: displayEndpoint(config.https_proxy),
  // Bypass settings are free-form. Hide the whole list if a malformed
  // entry may include userinfo, a URL, a query, or encoded credentials.
  no_proxy: config.no_proxy && /[@?#%\\=]|\/(?!\d{1,3}(?:[,;\s]|$))/.test(config.no_proxy) ? undefined : config.no_proxy ?? undefined,
  pacConfigured: Boolean(config.pac_url?.trim()),
  // Environment-only results are ambiguous, not confirmed lookup failures.
  ...(config.discoveryError && { discoveryError: true })
});
