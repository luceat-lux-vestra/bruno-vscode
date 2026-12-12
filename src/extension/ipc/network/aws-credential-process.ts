import childProcess from 'child_process';
import { join } from 'path';
import type { AwsV4Config } from './awsv4auth-helper';

type ProfileCredentials = Pick<AwsV4Config, 'accessKeyId' | 'secretAccessKey' | 'sessionToken'>;

// Preserve the previous helper budget as an outer bound on one shared SDK
// lookup. The public provider has no AbortSignal for credential_process.
const PROFILE_TIMEOUT_MS = 30_000;
// Retain the existing Windows cleanup budget so a stalled taskkill does
// not block settlement after the SDK process itself has exited.
const TASKKILL_TIMEOUT_MS = 5000;

export const lookupAwsProfile = (options: { profile: string; ignoreCache: true }): Promise<ProfileCredentials> =>
  new Promise((resolve, reject) => {
    const windows = process.platform === 'win32';
    const child = childProcess.fork(join(__dirname, 'aws-profile.js'), [], {
      detached: !windows,
      execArgv: [],
      env: process.versions.electron ? { ...process.env, ELECTRON_RUN_AS_NODE: '1' } : process.env,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc']
    });
    let credentials: ProfileCredentials | undefined;
    let failed = false;
    let stopping: Promise<void> | undefined;
    const timer = setTimeout(() => {
      failed = true;
      const pid = child.pid;
      if (!pid || child.exitCode !== null || child.signalCode !== null) {
        return;
      }
      // The SDK runs inside the process we own, so a shell exiting before
      // its helper does not make us lose the root of the lookup.
      if (windows && process.env.SystemRoot) {
        const taskkill = join(process.env.SystemRoot, 'System32', 'taskkill.exe');
        stopping = new Promise<void>((done) => {
          childProcess.execFile(taskkill, ['/PID', String(pid), '/T', '/F'], {
            windowsHide: true, timeout: TASKKILL_TIMEOUT_MS
          }, () => done());
        });
      } else if (!windows) {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          // Never kill only the parent or release its slot on a failed stop.
          // Wait for the actual close, just as for a failed taskkill.
        }
      }
    }, PROFILE_TIMEOUT_MS);
    child.once('message', (result: ProfileCredentials) => { credentials = result; });
    child.on('error', () => { failed = true; });
    child.once('close', async (code) => {
      clearTimeout(timer);
      await stopping;
      if (failed || code !== 0 || !credentials) {
        reject(new Error('AWS profile lookup failed'));

        return;
      }
      resolve(credentials);
    });
    child.send(options);
  });
