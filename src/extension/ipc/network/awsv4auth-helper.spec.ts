import { describe, expect, it, vi } from 'vitest';
import { fromIni } from '@aws-sdk/credential-providers';
import { resolveAwsV4Credentials } from './awsv4auth-helper';

vi.mock('@aws-sdk/credential-providers', () => ({ fromIni: vi.fn() }));

describe('AWS profile lookup ownership', () => {
  it('shares pending profile lookups and bounds distinct profiles until settlement', async () => {
    const releases: Array<(value: { accessKeyId: string; secretAccessKey: string }) => void> = [];
    const provider = vi.mocked(fromIni).mockImplementation(() => () => new Promise((resolve) => { releases.push(resolve); }));
    const lookup = (index: number) => resolveAwsV4Credentials({ awsv4config: { profileName: 'profile-' + index } });
    const requests = Array.from({ length: 8 }, (_, index) => lookup(index));
    const duplicate = lookup(0);
    const credentials = { accessKeyId: 'test-key', secretAccessKey: 'test-secret' };
    try {
      await expect(lookup(8)).rejects.toMatchObject({ code: 'EBUSY' });
      expect(provider).toHaveBeenCalledTimes(8);
      expect(releases).toHaveLength(8);
      releases[0](credentials);
      await expect(requests[0]).resolves.toMatchObject(credentials);
      await expect(duplicate).resolves.toMatchObject(credentials);
      const retry = lookup(8);
      await Promise.resolve();
      releases[8](credentials);
      await expect(retry).resolves.toMatchObject(credentials);
      expect(provider).toHaveBeenCalledTimes(9);
    } finally {
      releases.forEach((release) => release(credentials));
      await Promise.allSettled([...requests, duplicate]);
      provider.mockReset();
    }
  });
});
