import { NodeHttpHandler } from '@smithy/node-http-handler';
import childProcess from 'child_process';
import { isAbsolute, join } from 'path';
import { addAbortSignal } from 'node:stream';
import type { AwsV4Config } from './awsv4auth-helper';

type ProfileCredentials = Pick<AwsV4Config, 'accessKeyId' | 'secretAccessKey' | 'sessionToken'>;

type ProfileRequest = { kind: 'http'; request: Parameters<NodeHttpHandler['handle']>[0] };

// Credential responses are small XML or JSON documents. Bound the IPC copy
// independently of the profile deadline and never forward raw error messages.
const MAX_PROFILE_RESPONSE_BYTES = 1024 * 1024;
// Node system-error classifications recognized by Smithy's retry policy.
// Keep this boundary limited to known codes; never forward raw errors.
const retryableProfileCodes = new Set(['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN']);
const requestProfile = async (request: ProfileRequest['request'], abortSignal: AbortSignal) => {
  const handler = new NodeHttpHandler();
  try {
    const { response } = await handler.handle(request, { abortSignal });
    const chunks: Buffer[] = [];
    let size = 0;
    // The handler's request promise settles at headers. Own cancellation
    // of the response stream until its body has actually settled.
    for await (const chunk of addAbortSignal(abortSignal, response.body)) {
      size += chunk.length;
      if (size > MAX_PROFILE_RESPONSE_BYTES) {
        throw workerFailure();
      }
      chunks.push(chunk);
    }

    return { response: { ...response, body: Buffer.concat(chunks, size) } };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    // Preserve known transient classifications for the SDK retry policy,
    // not arbitrary error codes, messages, endpoints or credentials.
    return {
      errorName: (error as Error)?.name === 'TimeoutError' ? 'TimeoutError' : 'Error',
      ...((typeof code === 'string' && retryableProfileCodes.has(code) && !abortSignal.aborted && (error as Error)?.name !== 'AbortError') && { errorCode: code })
    };
  } finally {
    handler.destroy();
  }
};

// Bound one shared SDK lookup, including host HTTP and credential_process.
// The public provider has no AbortSignal for credential_process.
const PROFILE_TIMEOUT_MS = 30_000;
// Limit each Windows tree cleanup attempt after a lookup stops.
const TASKKILL_TIMEOUT_MS = 5000;

const workerFailure = () => Object.assign(new Error('AWS profile worker failed'), { code: 'EAWSPROFILE' });

const activeWorkers = new Set<() => void>();
let acceptingLookups = true;

export const activateAwsProfileWorkers = (): void => {
  acceptingLookups = true;
};

export const disposeAwsProfileWorkers = (): void => {
  acceptingLookups = false;
  for (const stop of activeWorkers) {
    stop();
  }
};

export const lookupAwsProfile = (
  options: { profile: string; ignoreCache: true }, onTimeout: () => void
): Promise<ProfileCredentials> =>
  new Promise((resolve, reject) => {
    const expiresAt = performance.now() + PROFILE_TIMEOUT_MS;
    const windows = process.platform === 'win32';
    const systemRoot = process.env.SystemRoot;
    // Never start a worker if its process tree cannot be stopped safely.
    if (!acceptingLookups || (windows && (!systemRoot || !isAbsolute(systemRoot)))) {
      reject(workerFailure());

      return;
    }
    let child: childProcess.ChildProcess;
    try {
      child = childProcess.fork(join(__dirname, 'aws-profile.js'), [], {
        detached: !windows,
        serialization: 'advanced',
        execArgv: [],
        env: process.versions.electron ? { ...process.env, ELECTRON_RUN_AS_NODE: '1' } : process.env,
        stdio: ['ignore', 'ignore', 'ignore', 'ipc']
      });
    } catch {
      reject(workerFailure());

      return;
    }
    let credentials: ProfileCredentials | 'provider-error' | undefined;
    let failed = false;
    let stopping: Promise<void> | undefined;
    let closed = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const stop = (canRetry: boolean) => {
      const pid = child.pid;
      if (closed || !pid || child.exitCode !== null || child.signalCode !== null) {
        return;
      }
      // The SDK runs inside the process we own, so a shell exiting before
      // its helper does not make us lose the root of the lookup.
      if (windows && systemRoot) {
        const taskkill = join(systemRoot, 'System32', 'taskkill.exe');
        stopping = new Promise<void>((done) => {
          const finish = (error: unknown) => {
            // Retry a failed tree stop once, after the same cleanup interval.
            if (error && canRetry && !closed) {
              retry = setTimeout(() => stop(false), TASKKILL_TIMEOUT_MS);
            }
            done();
          };
          try {
            childProcess.execFile(taskkill, ['/PID', String(pid), '/T', '/F'], {
              windowsHide: true, timeout: TASKKILL_TIMEOUT_MS
            }, finish);
          } catch (error) {
            finish(error);
          }
        });
      } else if (!windows) {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          // Never kill only the parent or release its slot on a failed stop.
          // Wait for the actual close, just as for a failed taskkill.
        }
      }
    };
    const transport = new AbortController();
    let pendingRequest: Promise<void> | undefined;
    let stopRequested = false;
    const requestStop = () => {
      if (!stopRequested) {
        stopRequested = true;
        transport.abort();
        stop(true);
      }
    };
    const dispose = () => {
      failed = true;
      requestStop();
    };
    activeWorkers.add(dispose);
    let timedOut = false;
    const expire = () => {
      if (!timedOut) {
        timedOut = true;
        failed = true;
        onTimeout();
      }
    };
    const timer = setTimeout(() => {
      expire();
      requestStop();
    }, Math.max(0, Math.ceil(expiresAt - performance.now())));
    child.on('message', (result: ProfileCredentials | 'provider-error' | ProfileRequest) => {
      if (closed || stopRequested) {
        return;
      }
      if (performance.now() >= expiresAt) {
        expire();
        requestStop();

        return;
      }
      if (pendingRequest || credentials || !result || (typeof result !== 'object' && result !== 'provider-error')) {
        dispose();

        return;
      }
      if (result === 'provider-error' || !('kind' in result)) {
        credentials = result;

        return;
      }
      if (result.kind !== 'http' || !['http:', 'https:'].includes(result.request?.protocol)) {
        dispose();

        return;
      }
      pendingRequest = requestProfile(result.request, transport.signal).then((reply) => {
        pendingRequest = undefined;
        if (closed || stopRequested) {
          return;
        }
        if (performance.now() >= expiresAt) {
          expire();
          requestStop();
        } else {
          child.send(reply, (error) => {
            if (error) {
              dispose();
            }
          });
        }
      }).catch(dispose);
    });
    child.on('error', () => { failed = true; });
    child.once('close', async (code) => {
      closed = true;
      if (performance.now() >= expiresAt) {
        expire();
      }
      clearTimeout(retry);
      clearTimeout(timer);
      transport.abort();
      await Promise.all([stopping, pendingRequest]);
      activeWorkers.delete(dispose);
      if (failed || code !== 0 || !credentials) {
        reject(workerFailure());
      } else if (credentials === 'provider-error') {
        reject(new Error('AWS profile lookup failed'));
      } else {
        resolve(credentials);
      }
    });
    try {
      child.send(options);
    } catch {
      failed = true;
      requestStop();
    }
  });
