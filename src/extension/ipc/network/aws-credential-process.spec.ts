import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import childProcess from 'child_process';
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { resolveAwsV4Credentials } from './awsv4auth-helper';
import { activateAwsProfileWorkers, disposeAwsProfileWorkers } from './aws-credential-process';

const timeoutError = { code: 'ETIMEDOUT', message: 'AWS profile lookup timed out' };
const transientCodes = ['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN'] as const;

const helperStopped = async (pid: number) => {
  try {
    process.kill(pid, 0);
    if (process.platform === 'linux') {
      const stat = await readFile(join('/proc', String(pid), 'stat'), 'utf8');

      return stat.slice(stat.lastIndexOf(')') + 2).startsWith('Z ');
    }

    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') {
      return true;
    }
    if (code === 'ENOENT') {
      try {
        process.kill(pid, 0);

        return false;
      } catch (failure) {
        if ((failure as NodeJS.ErrnoException).code === 'ESRCH') {
          return true;
        }
        throw failure;
      }
    }
    throw error;
  }
};

// credential_process is executed by the platform shell, not spawn(argv).
const fixtureCommand = (helper: string): string => {
  if (process.platform === 'win32') {
    // Expand each variable exactly once in cmd.exe, preserving literal
    // percent signs in the paths as well as spaces.
    vi.stubEnv('BRUNO_TEST_NODE_PATH', process.execPath);
    vi.stubEnv('BRUNO_TEST_CREDENTIAL_HELPER', helper);

    return '"%BRUNO_TEST_NODE_PATH%" "%BRUNO_TEST_CREDENTIAL_HELPER%"';
  }
  const quote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";

  return quote(process.execPath) + ' ' + quote(helper);
};

describe('AWS credential_process', () => {
  it('rejects Windows lookup before forking when SystemRoot is missing', async () => {
    const fork = vi.spyOn(childProcess, 'fork');
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }));
    vi.stubEnv('SystemRoot', undefined);
    try {
      await expect(resolveAwsV4Credentials({ awsv4config: { profileName: 'no-root' } }))
        .rejects.toMatchObject({ code: 'EAWSPROFILE' });
      expect(fork).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      fork.mockRestore();
    }
  });

  it('stops active workers once at deactivation and rejects new lookups until activation', async () => {
    const child = Object.assign(new EventEmitter(), { pid: 123, exitCode: null, signalCode: null, send: vi.fn() });
    const fork = vi.spyOn(childProcess, 'fork').mockReturnValue(child as unknown as childProcess.ChildProcess);
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'linux' } }));
    try {
      const pending = expect(resolveAwsV4Credentials({ awsv4config: { profileName: 'shutdown' } }))
        .rejects.toMatchObject({ code: 'EAWSPROFILE' });
      disposeAwsProfileWorkers();
      disposeAwsProfileWorkers();
      expect(kill).toHaveBeenCalledExactlyOnceWith(-123, 'SIGKILL');
      await expect(resolveAwsV4Credentials({ awsv4config: { profileName: 'after-shutdown' } }))
        .rejects.toMatchObject({ code: 'EAWSPROFILE' });
      expect(fork).toHaveBeenCalledOnce();
      child.emit('close', 1);
      await pending;
    } finally {
      child.emit('close', 1);
      activateAwsProfileWorkers();
      vi.unstubAllGlobals();
      kill.mockRestore();
      fork.mockRestore();
    }
  });

  it.skipIf(process.platform === 'win32')('stops a live credential command when the worker loses IPC', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bruno-aws-disconnect-'));
    const config = join(directory, 'config');
    const helper = join(directory, 'helper.cjs');
    const marker = join(directory, 'started');
    let worker: childProcess.ChildProcess | undefined;
    try {
      await writeFile(config, '[profile disconnect]\ncredential_process = ' + fixtureCommand(helper) + '\n');
      await writeFile(helper, [
        'require("fs").writeFileSync(' + JSON.stringify(marker) + ', String(process.pid));',
        'setTimeout(() => process.exit(1), 10000);'
      ].join('\n'));
      worker = childProcess.fork(join(__dirname, 'aws-profile.js'), [], {
        detached: true, execArgv: [],
        env: { ...process.env, AWS_CONFIG_FILE: config, AWS_SHARED_CREDENTIALS_FILE: join(directory, 'credentials') },
        stdio: ['ignore', 'ignore', 'ignore', 'ipc']
      });
      // Explicit parent-side IPC disconnect may suppress ChildProcess's close
      // event. The worker has no piped stdio, so exit confirms termination.
      const exited = new Promise<void>((resolve) => worker!.once('exit', () => resolve()));
      worker.send({ profile: 'disconnect', ignoreCache: true });
      const pid = await vi.waitFor(async () => {
        const value = Number(await readFile(marker, 'utf8'));
        expect(value).toBeGreaterThan(0);

        return value;
      }, { timeout: 3000 });
      worker.disconnect();
      await vi.waitFor(async () => expect(await helperStopped(pid)).toBe(true), { timeout: 3000 });
      await exited;
    } finally {
      if (worker?.pid && worker.exitCode === null && worker.signalCode === null) {
        try { process.kill(-worker.pid, 'SIGKILL'); } catch { /* already stopped */ }
      }
      await rm(directory, { recursive: true, force: true, maxRetries: 5 });
    }
  }, 10000);

  it('reloads a static profile with the public SDK without changing another profile', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bruno-aws-'));
    const file = join(directory, 'credentials');
    const lookup = (profileName: string) => resolveAwsV4Credentials({ awsv4config: { profileName } });
    const write = (key: string) => writeFile(file, [
      '[first]', 'aws_access_key_id = ' + key, 'aws_secret_access_key = secret',
      '[second]', 'aws_access_key_id = second', 'aws_secret_access_key = other'
    ].join('\n'));
    try {
      vi.stubEnv('AWS_CONFIG_FILE', join(directory, 'config'));
      vi.stubEnv('AWS_SHARED_CREDENTIALS_FILE', file);
      await write('original');
      await expect(Promise.all([lookup('first'), lookup('second')])).resolves.toMatchObject([
        { accessKeyId: 'original', secretAccessKey: 'secret' }, { accessKeyId: 'second', secretAccessKey: 'other' }
      ]);
      await write('updated');
      await expect(lookup('first')).resolves.toMatchObject({ accessKeyId: 'updated' });
    } finally {
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it.each([29999, 30000, 30001])('checks the profile deadline at child close (%i ms)', async (elapsed) => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    const child = Object.assign(new EventEmitter(), { pid: 123, exitCode: null, signalCode: null, send: vi.fn() });
    const fork = vi.spyOn(childProcess, 'fork').mockReturnValue(child as unknown as childProcess.ChildProcess);
    try {
      const pending = resolveAwsV4Credentials({ awsv4config: { profileName: 'deadline' } });
      const assertion = elapsed >= 30000 ? expect(pending).rejects.toMatchObject(timeoutError)
        : expect(pending).resolves.toMatchObject({ accessKeyId: 'key' });
      child.emit('message', { accessKeyId: 'key', secretAccessKey: 'secret' });
      clock.mockReturnValue(elapsed);
      child.emit('close', 0);
      await assertion;
    } finally {
      clock.mockRestore();
      fork.mockRestore();
    }
  });

  it('fails closed on worker startup errors without exposing paths or retaining the failed slot', async () => {
    const fork = vi.spyOn(childProcess, 'fork').mockImplementation(() => { throw new Error('/private/path'); });
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        await expect(resolveAwsV4Credentials({ awsv4config: { profileName: 'startup' } }))
          .rejects.toMatchObject({ code: 'EAWSPROFILE', message: 'AWS profile worker failed' });
      }
      expect(fork).toHaveBeenCalledTimes(2);
    } finally {
      fork.mockRestore();
    }
  });

  it.each(['close', 'taskkill', 'retry'])('holds the Windows lookup until both cleanup events settle (%s first)', async (first) => {
    const child = Object.assign(new EventEmitter(), { pid: 123, exitCode: null, signalCode: null, send: vi.fn() });
    const fork = vi.spyOn(childProcess, 'fork').mockReturnValue(child as unknown as childProcess.ChildProcess);
    let finishStop!: () => void;
    const stop = vi.spyOn(childProcess, 'execFile').mockImplementation(((_file, _args, _options, callback) => {
      finishStop = () => callback(new Error('taskkill failed'));
    }) as typeof childProcess.execFile);
    const lookup = () => resolveAwsV4Credentials({ awsv4config: { profileName: 'windows' } });
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }));
    vi.stubEnv('SystemRoot', tmpdir());
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const pending = expect(lookup()).rejects.toMatchObject(timeoutError);
      expect(fork).toHaveBeenCalledOnce();
      expect(fork.mock.calls[0][2]).toMatchObject({ detached: false });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(stop).toHaveBeenCalledOnce();
      const close = () => child.emit('close', 1);
      const events = first === 'close' ? [close, finishStop] : [finishStop, close];
      events[0]();
      await vi.advanceTimersByTimeAsync(0);
      await pending;
      await expect(lookup()).rejects.toMatchObject(timeoutError);
      expect(fork).toHaveBeenCalledOnce();
      if (first === 'retry') {
        await vi.advanceTimersByTimeAsync(5000);
        expect(stop).toHaveBeenCalledTimes(2);
        finishStop();
        await vi.advanceTimersByTimeAsync(30_000);
        await expect(lookup()).rejects.toMatchObject(timeoutError);
        expect(fork).toHaveBeenCalledOnce();
        expect(stop).toHaveBeenCalledTimes(2);
      }
      events[1]();
      await vi.advanceTimersByTimeAsync(0);
      const retried = lookup();
      expect(fork).toHaveBeenCalledTimes(2);
      child.emit('message', { accessKeyId: 'new', secretAccessKey: 'secret' });
      child.emit('close', 0);
      await expect(retried).resolves.toMatchObject({ accessKeyId: 'new' });
    } finally {
      child.emit('close', 1);
      finishStop?.();
      vi.useRealTimers();
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      stop.mockRestore();
      fork.mockRestore();
    }
  });

  it('stops a stalled helper and reloads the profile after it closes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bruno-aws-'));
    const config = join(directory, 'config');
    const helper = join(directory, 'helper.cjs');
    const marker = join(directory, 'started');
    const fork = vi.spyOn(childProcess, 'fork');
    const outstanding = new Set<Promise<unknown>>();
    const workers = new Set<childProcess.ChildProcess>();
    const lookup = () => {
      const result = resolveAwsV4Credentials({ awsv4config: { profileName: 'helper' } });
      outstanding.add(result);
      const child = fork.mock.results.at(-1)?.value;
      if (child && !workers.has(child) && child.exitCode === null && child.signalCode === null) {
        workers.add(child);
        child.once('close', () => workers.delete(child));
      }
      const settled = () => outstanding.delete(result);
      void result.then(settled, settled);

      return result;
    };
    try {
      vi.stubEnv('AWS_CONFIG_FILE', config);
      vi.stubEnv('AWS_SHARED_CREDENTIALS_FILE', join(directory, 'credentials'));
      await writeFile(config, '[profile helper]\ncredential_process = ' + fixtureCommand(helper) + '\n');
      await writeFile(helper, [
        'require("fs").writeFileSync(' + JSON.stringify(marker) + ', String(process.pid));',
        'setTimeout(() => process.exit(1), 8000);'
      ].join('\n'));
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const stalled = lookup();
      const pid = await vi.waitFor(async () => {
        const value = Number(await readFile(marker, 'utf8'));
        expect(value).toBeGreaterThan(0);

        return value;
      }, { timeout: 3000 });
      const duplicate = lookup();
      await vi.advanceTimersByTimeAsync(30_000);
      vi.useRealTimers();
      // Check before awaiting the result so a helper that merely exits on
      // its own after eight seconds cannot satisfy the timeout assertion.
      await vi.waitFor(async () => expect(await helperStopped(pid)).toBe(true), { timeout: 3000 });
      await expect(stalled).rejects.toMatchObject(timeoutError);
      await expect(duplicate).rejects.toMatchObject(timeoutError);

      await writeFile(helper, 'console.log(JSON.stringify({ Version: 1, AccessKeyId: "key", SecretAccessKey: "secret" }));');
      // Poll only for release of the old lookup. Once a new process starts,
      // await that single SDK result under the original integration test budget.
      const { retry } = await vi.waitFor(async () => {
        const retry = lookup();
        if (fork.mock.calls.length === 1) {
          await expect(retry).rejects.toMatchObject(timeoutError);
          throw new Error('SDK worker has not closed');
        }

        return { retry };
      });
      await expect(retry).resolves.toMatchObject({ accessKeyId: 'key', secretAccessKey: 'secret' });
      expect(fork).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      disposeAwsProfileWorkers();
      try {
        await vi.waitFor(() => {
          expect(outstanding.size).toBe(0);
          expect(workers.size).toBe(0);
        }, { timeout: 6000 });
      } catch (error) {
        // Preserve the bounded failure while arranging fixture removal only
        // once all outstanding workers have actually closed.
        const closed = [...workers].map((worker) => new Promise<void>((resolve) => {
          worker.once('close', () => resolve());
        }));
        void Promise.allSettled([...outstanding, ...closed])
          .then(() => rm(directory, { recursive: true, force: true, maxRetries: 5 }))
          .catch(() => undefined);
        throw error;
      } finally {
        activateAwsProfileWorkers();
        fork.mockRestore();
        vi.unstubAllEnvs();
      }
      await rm(directory, { recursive: true, force: true, maxRetries: 5 });
    }
  }, 15000);
});

it.each([
  [false, undefined] as const, [true, undefined] as const,
  ...transientCodes.map((code, index) => [index % 2 === 1, code] as const)
])('uses the extension host for a profile STS request (web identity=%s, transient error=%s)', async (webIdentity, transientError) => {
  const { NodeHttpHandler } = await import('@smithy/node-http-handler');
  const { Readable } = await import('node:stream');
  const directory = await mkdtemp(join(tmpdir(), 'bruno-aws-sts-'));
  const config = join(directory, 'config');
  const token = join(directory, 'token');
  const operation = webIdentity ? 'AssumeRoleWithWebIdentity' : 'AssumeRole';
  const handle = vi.spyOn(NodeHttpHandler.prototype, 'handle').mockImplementation(async () => ({
    response: {
      statusCode: 200, headers: { 'content-type': 'text/xml' },
      body: Readable.from([Buffer.from([
        '<' + operation + 'Response><' + operation + 'Result><Credentials>',
        '<AccessKeyId>resolved</AccessKeyId><SecretAccessKey>secret</SecretAccessKey>',
        '<SessionToken>token</SessionToken><Expiration>2099-01-01T00:00:00Z</Expiration>',
        '</Credentials></' + operation + 'Result></' + operation + 'Response>'
      ].join(''))])
    }
  }));
  try {
    vi.stubEnv('AWS_CONFIG_FILE', config);
    vi.stubEnv('AWS_SHARED_CREDENTIALS_FILE', join(directory, 'credentials'));
    vi.stubEnv('AWS_ENDPOINT_URL_STS', 'http://127.0.0.1:1');
    vi.stubEnv('AWS_MAX_ATTEMPTS', transientError ? '2' : '1');
    vi.stubEnv('AWS_RETRY_MODE', 'standard');
    if (transientError) {
      handle.mockRejectedValueOnce(Object.assign(new Error('private request details'), { code: transientError }));
    }
    await writeFile(token, 'test-token');
    await writeFile(config, [
      '[profile target]', 'role_arn = arn:aws:iam::123456789012:role/test', 'region = us-east-1',
      webIdentity ? 'web_identity_token_file = ' + token : 'source_profile = source',
      '[profile source]', 'aws_access_key_id = source', 'aws_secret_access_key = test'
    ].join('\n'));
    const result = await resolveAwsV4Credentials({ awsv4config: { profileName: 'target' } });
    expect(handle).toHaveBeenCalledTimes(transientError ? 2 : 1);
    const [request, options] = handle.mock.calls[0];
    expect(request.body).toContain('Action=' + operation);
    if (!webIdentity) {
      expect(request.headers.authorization).toContain('AWS4-HMAC-SHA256');
    }
    expect(options?.abortSignal).toBeDefined();
    expect(result).toMatchObject({ accessKeyId: 'resolved', secretAccessKey: 'secret', sessionToken: 'token' });
  } finally {
    handle.mockRestore();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

it.each(['oversize', 'error', 'unknown-code', ...transientCodes, 'cancel'])('bounds profile HTTP work and sanitizes worker replies (%s)', async (mode) => {
  const { NodeHttpHandler } = await import('@smithy/node-http-handler');
  const { Readable } = await import('node:stream');
  const child = Object.assign(new EventEmitter(), { pid: 123, exitCode: null, signalCode: null, send: vi.fn() });
  const fork = vi.spyOn(childProcess, 'fork').mockReturnValue(child as unknown as childProcess.ChildProcess);
  const handle = vi.spyOn(NodeHttpHandler.prototype, 'handle').mockImplementation(async (_request, { abortSignal }) => {
    if (mode === 'cancel') {
      await new Promise<void>((resolve) => (abortSignal as AbortSignal).addEventListener('abort', () => resolve(), { once: true }));
    }
    if (mode !== 'oversize') {
      throw Object.assign(new Error('private request details'), {
        code: mode === 'unknown-code' ? 'private code' : mode
      });
    }

    return {
      response: { statusCode: 200, headers: {}, body: Readable.from([Buffer.alloc(1024 * 1024), Buffer.alloc(1)]) }
    };
  });
  try {
    const result = expect(resolveAwsV4Credentials({ awsv4config: { profileName: 'failure' } }))
      .rejects.toMatchObject({ code: 'EAWSPROFILE' });
    child.emit('message', { kind: 'http', request: { protocol: 'https:' } });
    expect(handle).toHaveBeenCalledOnce();
    if (mode !== 'cancel') {
      const errorCode = transientCodes.find((code) => code === mode);
      await vi.waitFor(() => expect(child.send).toHaveBeenNthCalledWith(2, {
        errorName: 'Error', ...(errorCode && { errorCode })
      }, expect.any(Function)));
    }
    child.emit('close', 1);
    await result;
    if (mode === 'cancel') {
      expect(child.send).toHaveBeenCalledOnce();
    }
  } finally {
    child.emit('close', 1);
    handle.mockRestore();
    fork.mockRestore();
  }
});

it('cancels a stalled profile response body after headers have arrived', async () => {
  const { NodeHttpHandler } = await import('@smithy/node-http-handler');
  const { Readable } = await import('node:stream');
  let reading = false;
  const body = new Readable({
    read() {
      reading = true;
      // Leave the response open without producing a chunk or EOF.
    }
  });
  const child = Object.assign(new EventEmitter(), { pid: 123, exitCode: null, signalCode: null, send: vi.fn() });
  const fork = vi.spyOn(childProcess, 'fork').mockReturnValue(child as unknown as childProcess.ChildProcess);
  const handle = vi.spyOn(NodeHttpHandler.prototype, 'handle').mockResolvedValue({
    response: { statusCode: 200, headers: {}, body }
  });
  try {
    const result = expect(resolveAwsV4Credentials({ awsv4config: { profileName: 'stalled-body' } }))
      .rejects.toMatchObject({ code: 'EAWSPROFILE' });
    child.emit('message', { kind: 'http', request: { protocol: 'https:' } });
    await vi.waitFor(() => expect(reading).toBe(true));
    child.emit('close', 1);
    await vi.waitFor(() => expect(body.destroyed).toBe(true));
    await result;
    expect(child.send).toHaveBeenCalledOnce();
    // A settled body must not strand the profile's bounded lookup slot.
    const retry = resolveAwsV4Credentials({ awsv4config: { profileName: 'stalled-body' } });
    expect(fork).toHaveBeenCalledTimes(2);
    child.emit('message', { accessKeyId: 'new', secretAccessKey: 'secret' });
    child.emit('close', 0);
    await expect(retry).resolves.toMatchObject({ accessKeyId: 'new' });
  } finally {
    body.destroy();
    child.emit('close', 1);
    handle.mockRestore();
    fork.mockRestore();
  }
});
