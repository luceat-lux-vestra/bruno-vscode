import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import childProcess from 'child_process';
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { resolveAwsV4Credentials } from './awsv4auth-helper';

describe('AWS credential_process', () => {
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

  it.each(['close', 'taskkill'])('holds the Windows lookup until both cleanup events settle (%s first)', async (first) => {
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
      const pending = lookup();
      expect(fork).toHaveBeenCalledOnce();
      expect(fork.mock.calls[0][2]).toMatchObject({ detached: false });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(stop).toHaveBeenCalledOnce();
      const close = () => child.emit('close', 1);
      const events = first === 'close' ? [close, finishStop] : [finishStop, close];
      events[0]();
      await vi.advanceTimersByTimeAsync(0);
      const duplicate = lookup();
      expect(fork).toHaveBeenCalledOnce();
      events[1]();
      await expect(Promise.all([pending, duplicate])).resolves.toEqual([{ profileName: 'windows' }, { profileName: 'windows' }]);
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
    const lookup = () => resolveAwsV4Credentials({ awsv4config: { profileName: 'helper' } });
    try {
      vi.stubEnv('AWS_CONFIG_FILE', config);
      vi.stubEnv('AWS_SHARED_CREDENTIALS_FILE', join(directory, 'credentials'));
      await writeFile(config, '[profile helper]\ncredential_process = "' + process.execPath + '" "' + helper + '"\n');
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
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 3000 });
      await expect(stalled).resolves.toEqual({ profileName: 'helper' });
      await expect(duplicate).resolves.toEqual({ profileName: 'helper' });

      await writeFile(helper, 'console.log(JSON.stringify({ Version: 1, AccessKeyId: "key", SecretAccessKey: "secret" }));');
      await expect(lookup()).resolves.toMatchObject({ accessKeyId: 'key', secretAccessKey: 'secret' });
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true, maxRetries: 5 });
    }
  }, 15000);
});
