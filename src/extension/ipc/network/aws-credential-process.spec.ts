import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { resolveAwsV4Credentials } from './awsv4auth-helper';

const transientCodes = ['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN'] as const;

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

describe('AWS SDK profile resolution in the host', () => {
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

  it('loads and reloads a real credential_process profile', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bruno-aws-process-'));
    const config = join(directory, 'config');
    const helper = join(directory, 'helper.cjs');
    const lookup = () => resolveAwsV4Credentials({ awsv4config: { profileName: 'helper' } });
    const write = (key: string) => writeFile(helper, 'console.log(JSON.stringify({ Version: 1, AccessKeyId: ' + JSON.stringify(key) + ', SecretAccessKey: "secret" }));');
    try {
      vi.stubEnv('AWS_CONFIG_FILE', config);
      vi.stubEnv('AWS_SHARED_CREDENTIALS_FILE', join(directory, 'credentials'));
      await writeFile(config, '[profile helper]\ncredential_process = ' + fixtureCommand(helper) + '\n');
      await write('first');
      await expect(lookup()).resolves.toMatchObject({ accessKeyId: 'first', secretAccessKey: 'secret' });
      await write('second');
      await expect(lookup()).resolves.toMatchObject({ accessKeyId: 'second', secretAccessKey: 'secret' });
    } finally {
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true, maxRetries: 5 });
    }
  });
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
    const [request] = handle.mock.calls[0];
    expect(request.body).toContain('Action=' + operation);
    if (!webIdentity) {
      expect(request.headers.authorization).toContain('AWS4-HMAC-SHA256');
    }
    expect(result).toMatchObject({ accessKeyId: 'resolved', secretAccessKey: 'secret', sessionToken: 'token' });
  } finally {
    handle.mockRestore();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});
