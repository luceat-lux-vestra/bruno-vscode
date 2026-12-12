import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { resolveAwsV4Credentials } from './awsv4auth-helper';

describe('AWS credential_process', () => {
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
