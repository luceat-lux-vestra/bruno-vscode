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

  it.each(['cancel', 'deadline'])('permits a fresh lookup after caller %s while the first SDK lookup is pending', async (mode) => {
    let release!: (value: typeof credentials) => void;
    const pending = new Promise<typeof credentials>((resolve) => { release = resolve; });
    mockFromIni.mockImplementationOnce(() => () => pending)
      .mockImplementationOnce(() => async () => credentials);
    const original = { awsv4config: { profileName: 'updated-profile' } };
    const lookup = () => resolveAwsV4Credentials(original);
    const controller = new AbortController();
    const deadline = mode === 'deadline' ? createRequestDeadline(100) : undefined;
    const first = waitForProxyResolution(lookup, controller.signal, deadline);
    const rejected = expect(first).rejects.toMatchObject({
      code: mode === 'deadline' ? 'ECONNABORTED' : 'ERR_CANCELED'
    });
    try {
      // Allow waitForProxyResolution to start the SDK call before cancellation.
      await Promise.resolve();
      expect(mockFromIni).toHaveBeenCalledTimes(1);
      if (mode === 'cancel') {
        controller.abort();
      }
      await rejected;
      await expect(lookup()).resolves.toMatchObject(credentials);
      expect(mockFromIni).toHaveBeenCalledTimes(2);
      expect(original.awsv4config).toEqual({ profileName: 'updated-profile' });
    } finally {
      controller.abort();
      release(credentials);
      await Promise.allSettled([first, pending]);
    }
  });

  it('uses a fresh provider after a failed lookup', async () => {
    mockFromIni.mockImplementationOnce(() => async () => { throw new Error('provider failed'); })
      .mockImplementationOnce(() => async () => credentials);
    const request = { awsv4config: { profileName: 'retry' } };
    await expect(resolveAwsV4Credentials(request)).resolves.toEqual(request.awsv4config);
    await expect(resolveAwsV4Credentials(request)).resolves.toMatchObject(credentials);
    expect(mockFromIni).toHaveBeenCalledTimes(2);
  });
});
