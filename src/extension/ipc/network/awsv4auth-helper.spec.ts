import { beforeEach, describe, expect, it, vi } from 'vitest';
import axios, { AxiosAdapter, AxiosResponse, InternalAxiosRequestConfig } from 'axios';
import { addAwsV4Interceptor, resolveAwsV4Credentials, AwsV4Config } from './awsv4auth-helper';
import { createRequestDeadline, waitForProxyResolution } from './request-lifecycle';

const mockFromIni = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/credential-providers', () => ({ fromIni: mockFromIni }));

const accessKeyId = 'AKIAEXAMPLE';
const profileAccessKeyId = 'PROFILE-KEY';

const echoAdapter: AxiosAdapter = (config: InternalAxiosRequestConfig) =>
  Promise.resolve({ data: '', status: 200, statusText: 'OK', headers: {}, config } as AxiosResponse);

const send = async (awsv4config: AwsV4Config) => {
  const instance = axios.create({ adapter: echoAdapter });
  addAwsV4Interceptor(instance, { awsv4config });
  const response = await instance.request({
    url: 'https://abc123.execute-api.us-east-1.amazonaws.com/prod/items',
    method: 'post',
    headers: { 'content-type': 'application/json' },
    data: JSON.stringify({ hello: 'world' })
  });
  return response.config.headers as Record<string, string | undefined>;
};

describe('addAwsV4Interceptor signs requests with Signature v4', () => {
  it('adds an Authorization header scoped to the given region and service', async () => {
    const headers = await send({ accessKeyId, secretAccessKey: 'secret', region: 'us-east-1', service: 'execute-api' });

    expect(headers.Authorization).toContain(`AWS4-HMAC-SHA256 Credential=${accessKeyId}/`);
    expect(headers.Authorization).toContain('/us-east-1/execute-api/aws4_request');
    expect(headers['X-Amz-Date']).toMatch(/^\d{8}T\d{6}Z$/);
    expect(headers['X-Amz-Security-Token']).toBeUndefined();
  });

  it('includes the session token when temporary credentials are used', async () => {
    const headers = await send({ accessKeyId, secretAccessKey: 'secret', sessionToken: 'session-token', region: 'eu-west-1', service: 's3' });

    expect(headers['X-Amz-Security-Token']).toBe('session-token');
    expect(headers.Authorization).toContain('/eu-west-1/s3/aws4_request');
  });

  it('leaves the request unsigned when the access keys are missing', async () => {
    const headers = await send({ region: 'us-east-1', service: 'execute-api' });

    expect(headers.Authorization).toBeUndefined();
    expect(headers['X-Amz-Date']).toBeUndefined();
  });
});

describe('resolveAwsV4Credentials', () => {
  beforeEach(() => mockFromIni.mockReset());

  it('returns the config untouched when no profile is set', async () => {
    const awsv4config = { accessKeyId, secretAccessKey: 'secret', region: 'us-east-1' };

    expect(await resolveAwsV4Credentials({ awsv4config })).toEqual(awsv4config);
    expect(mockFromIni).not.toHaveBeenCalled();
  });

  it('fills the keys from the named profile', async () => {
    mockFromIni.mockReturnValue(async () => ({ accessKeyId: profileAccessKeyId, secretAccessKey: 'profile-secret', sessionToken: 'profile-token' }));

    const resolved = await resolveAwsV4Credentials({ awsv4config: { profileName: 'staging', region: 'us-east-1' } });

    expect(mockFromIni).toHaveBeenCalledWith({ profile: 'staging', ignoreCache: true });
    expect(resolved).toEqual({ profileName: 'staging', region: 'us-east-1', accessKeyId: profileAccessKeyId, secretAccessKey: 'profile-secret', sessionToken: 'profile-token' });
  });

  it('keeps the config when the profile cannot be loaded', async () => {
    mockFromIni.mockReturnValue(async () => {
      throw new Error('Profile staging not found');
    });
    const awsv4config = { profileName: 'staging', region: 'us-east-1' };

    expect(await resolveAwsV4Credentials({ awsv4config })).toEqual(awsv4config);
  });
});

describe('AWS profile lookup lifetime', () => {
  beforeEach(() => mockFromIni.mockReset());
  const credentials = { accessKeyId: 'test-key', secretAccessKey: 'test-secret' };

  it('shares unsettled lookups for one profile without blocking unrelated profiles', async () => {
    const releases = new Map<string, (value: typeof credentials) => void>();
    mockFromIni.mockImplementation(({ profile }) => () => new Promise((resolve) => {
      releases.set(profile, resolve);
    }));
    const lookup = (index: number) => resolveAwsV4Credentials({ awsv4config: { profileName: 'profile-' + index } });
    const requests = Array.from({ length: 8 }, (_, index) => lookup(index));
    const duplicate = lookup(0);
    const unrelated = lookup(8);
    try {
      await Promise.resolve();
      expect(mockFromIni).toHaveBeenCalledTimes(9);
      expect(releases.size).toBe(9);
      releases.get('profile-8')!(credentials);
      await expect(unrelated).resolves.toMatchObject(credentials);
      releases.get('profile-0')!(credentials);
      await expect(requests[0]).resolves.toMatchObject(credentials);
      await expect(duplicate).resolves.toMatchObject(credentials);
      const retry = lookup(0);
      await Promise.resolve();
      expect(mockFromIni).toHaveBeenCalledTimes(10);
      releases.get('profile-0')!(credentials);
      await expect(retry).resolves.toMatchObject(credentials);
    } finally {
      releases.forEach((release) => release(credentials));
      await Promise.allSettled([...requests, duplicate, unrelated]);
    }
  });

  it('retains the SDK lookup after the caller cancels', async () => {
    let release!: (value: typeof credentials) => void;
    mockFromIni.mockImplementation(() => () => new Promise((resolve) => { release = resolve; }));
    const original = { awsv4config: { profileName: 'cancelled' } };
    const lookup = () => resolveAwsV4Credentials(original);
    const controller = new AbortController();
    const first = waitForProxyResolution(lookup, controller.signal);
    const cancelled = expect(first).rejects.toMatchObject({ code: 'ERR_CANCELED' });
    let retry: Promise<AwsV4Config> | undefined;
    try {
      await vi.waitFor(() => expect(mockFromIni).toHaveBeenCalledOnce());
      controller.abort();
      await cancelled;
      retry = lookup();
      expect(mockFromIni).toHaveBeenCalledOnce();
      release(credentials);
      await expect(retry).resolves.toMatchObject(credentials);
      expect(original.awsv4config).toEqual({ profileName: 'cancelled' });
    } finally {
      controller.abort();
      release?.(credentials);
      await Promise.allSettled([first, ...(retry ? [retry] : [])]);
    }
  });

  it('retains the SDK lookup after the caller deadline expires', async () => {
    let release!: (value: typeof credentials) => void;
    mockFromIni.mockImplementation(() => () => new Promise((resolve) => { release = resolve; }));
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const controller = new AbortController();
    const lookup = () => resolveAwsV4Credentials({ awsv4config: { profileName: 'deadline' } });
    const first = waitForProxyResolution(lookup, controller.signal, createRequestDeadline(100));
    const expired = expect(first).rejects.toMatchObject({ code: 'ECONNABORTED' });
    let retry: Promise<AwsV4Config> | undefined;
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(mockFromIni).toHaveBeenCalledOnce();
      clock.mockReturnValue(100);
      await vi.advanceTimersByTimeAsync(100);
      await expired;
      retry = lookup();
      expect(mockFromIni).toHaveBeenCalledOnce();
      release(credentials);
      await expect(retry).resolves.toMatchObject(credentials);
    } finally {
      controller.abort();
      release?.(credentials);
      await Promise.allSettled([first, ...(retry ? [retry] : [])]);
      vi.useRealTimers();
      clock.mockRestore();
    }
  });

  it('releases failed lookups so the same profile can be retried', async () => {
    mockFromIni.mockImplementationOnce(() => async () => { throw new Error('provider failed'); })
      .mockImplementationOnce(() => async () => credentials);
    const request = { awsv4config: { profileName: 'retry' } };
    await expect(resolveAwsV4Credentials(request)).resolves.toEqual(request.awsv4config);
    await expect(resolveAwsV4Credentials(request)).resolves.toMatchObject(credentials);
    expect(mockFromIni).toHaveBeenCalledTimes(2);
  });
});
