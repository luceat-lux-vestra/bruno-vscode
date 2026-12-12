import { execFile, spawn } from 'child_process';
import { join } from 'path';
import { externalDataInterceptor } from '@smithy/core/config';

// The SDK promisifies its exec hook and validates the resulting JSON itself.
// Bound the actual process, independently of any one request waiting for it.
const PROCESS_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;

type ExecCallback = (error: Error | null, result?: { stdout: string }) => void;

const runCredentialProcess = (command: string, callback: ExecCallback): void => {
  const windows = process.platform === 'win32';
  // Keep the SDK's shell command semantics. On POSIX the shell and helper
  // need a separate process group so killing the shell cannot orphan the helper.
  const child = spawn(command, {
    shell: true, detached: !windows, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
  });
  let failure: Error | undefined;
  const chunks: Buffer[] = [];
  const stop = () => {
    if (failure) {
      return;
    }
    failure = new Error('AWS credential process exceeded its time or output limit');
    child.stdout.destroy();
    child.stderr.destroy();
    if (!child.pid) {
      return;
    }
    if (windows) {
      if (child.exitCode !== null || child.signalCode !== null) {
        return;
      }
      if (!process.env.SystemRoot) {
        child.kill();

        return;
      }
      const taskkill = join(process.env.SystemRoot, 'System32', 'taskkill.exe');
      execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }, (error) => {
        if (error && child.exitCode === null && child.signalCode === null) {
          child.kill();
        }
      });
    } else {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // The group may already have exited.
        child.kill('SIGKILL');
      }
    }
  };
  const timer = setTimeout(stop, PROCESS_TIMEOUT_MS);
  let stdoutBytes = 0;
  let stderrBytes = 0;
  child.stdout.on('data', (data: Buffer) => {
    stdoutBytes += data.length;
    if (stdoutBytes > MAX_OUTPUT_BYTES) {
      stop();
    } else {
      chunks.push(data);
    }
  });
  child.stderr.on('data', (data: Buffer) => {
    stderrBytes += data.length;
    if (stderrBytes > MAX_OUTPUT_BYTES) {
      stop();
    }
  });
  child.on('error', (error) => { failure = error; });
  child.stdout.on('error', stop);
  child.stderr.on('error', stop);
  // The lookup owns its slot until the child and its pipes have closed.
  child.once('close', (code) => {
    clearTimeout(timer);
    if (failure || code !== 0) {
      callback(failure || new Error('AWS credential process failed'));

      return;
    }
    callback(null, { stdout: Buffer.concat(chunks).toString('utf8') });
  });
};

// The locked SDK consults Smithy's exec hook even for nested source profiles.
// Scope it to overlapping lookups in this bundle, leaving Node's exec untouched.
let activeLookups = 0;
export const withBoundedCredentialProcess = async <T>(lookup: () => Promise<T>): Promise<T> => {
  const tokens = externalDataInterceptor.getTokenRecord();
  if (!activeLookups) {
    if (tokens.exec !== undefined) {
      throw new Error('AWS credential process hook already configured');
    }
    externalDataInterceptor.interceptToken('exec', runCredentialProcess);
  }
  activeLookups++;
  try {
    return await lookup();
  } finally {
    activeLookups--;
    if (!activeLookups && tokens.exec === runCredentialProcess) {
      delete tokens.exec;
    }
  }
};
