import type https from 'https';
import { join } from 'path';
import { Worker } from 'worker_threads';
import { createHash } from 'crypto';
import { readFile } from 'fs/promises';
import { fileURLToPath } from 'url';
import { monotonicNow } from './request-lifecycle';

// Match the shared resolver's download timeout, redirect limit and cache TTL.
// Bound retained entries; a rejected download is never cached.
const CACHE_TTL_MS = 5 * 60 * 1000;
const DOWNLOAD_TIMEOUT_MS = 5000;
const MAX_CACHE_ENTRIES = 32;
type Entry = { expiresAt: number; script: Promise<string | undefined> };
const cache = new Map<string, Entry>();

type PacTrust = Pick<https.AgentOptions, 'ca' | 'rejectUnauthorized'>;

// The VS Code extension host patches http(s).request and can replace the
// configured agent. Download in a fresh worker, using Axios's normal redirect
// and authorization handling, with only PAC-specific TLS trust options.
// This worker belongs to the shared cache fill, not to any individual caller.
const downloadPacScript = async (source: string, trust: PacTrust): Promise<string | undefined> => {
  let worker: Worker | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<string | undefined>((resolve, reject) => {
      worker = new Worker(join(__dirname, 'pac-worker.js'), {
        workerData: { operation: 'download', source, trust, timeout: DOWNLOAD_TIMEOUT_MS }
      });
      // Bound the whole cache fill, including worker startup and response
      // body, without canceling it when one waiting request is canceled.
      timer = setTimeout(() => resolve(undefined), DOWNLOAD_TIMEOUT_MS);
      worker.once('message', (script: unknown) => resolve(typeof script === 'string' ? script : undefined));
      worker.once('error', () => reject(new Error('PAC download worker failed')));
      worker.once('exit', () => reject(new Error('PAC download worker exited without a result')));
    });
  } finally {
    clearTimeout(timer);
    if (worker) await worker.terminate().catch((): undefined => undefined);
  }
};

export const getPacScript = (source: string, tlsOptions: https.AgentOptions): Promise<string | undefined> => {
  const ca = tlsOptions.ca;
  const trust = {
    ca: Array.isArray(ca) ? ca.map(value => value.toString()) : ca?.toString(),
    rejectUnauthorized: tlsOptions.rejectUnauthorized !== false
  };
  // Include trust settings even for HTTP sources (redirects may reach HTTPS).
  // Hash the key so credentials in a PAC URL are not retained in cache keys.
  const key = createHash('sha256').update(JSON.stringify([source, trust])).digest('hex');
  const now = monotonicNow();
  const cached = cache.get(key);
  if (cached && cached.expiresAt > now) return cached.script;
  cache.delete(key);

  const entry: Entry = {
    expiresAt: now + CACHE_TTL_MS,
    script: (async (): Promise<string | undefined> => {
      if (source.startsWith('file://')) {
        try {
          return await readFile(fileURLToPath(source), 'utf8');
        } catch {
          return undefined;
        }
      }
      return downloadPacScript(source, trust);
    })()
  };
  cache.set(key, entry);
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  const evictFailedEntry = () => {
    if (cache.get(key) === entry) cache.delete(key);
  };
  // Do not retain ordinary failures or worker infrastructure rejections.
  void entry.script.then(script => {
    if (script === undefined) evictFailedEntry();
  }, evictFailedEntry);
  return entry.script;
};
