import type { AxiosInstance } from 'axios';
import { aws4Interceptor } from 'aws4-axios';
import { fromIni } from '@aws-sdk/credential-providers';

export interface AwsV4Config {
  profileName?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  sessionToken?: string;
  region?: string;
  service?: string;
}

export interface RequestWithAwsConfig {
  awsv4config?: AwsV4Config;
}

function isStrPresent(str: string | undefined | null): boolean {
  return Boolean(str && str !== '' && str !== 'undefined');
}

// Preserve upstream's extension-host SDK transport. The SDK does not expose
// credential_process cancellation through fromIni. A caller can stop waiting,
// but share its pending profile lookup until actual settlement. Do not impose
// a cross-profile worker quota or cache resolved credentials.
type ProfileCredentials = Awaited<ReturnType<ReturnType<typeof fromIni>>>;
const pendingProfiles = new Map<string, Promise<ProfileCredentials>>();

const lookupProfile = (profile: string): Promise<ProfileCredentials> => {
  const pending = pendingProfiles.get(profile);
  if (pending) {
    return pending;
  }

  const operation = Promise.resolve().then(() => fromIni({ profile, ignoreCache: true })());
  pendingProfiles.set(profile, operation);
  const release = () => pendingProfiles.delete(profile);
  void operation.then(release, release);

  return operation;
};

async function resolveAwsV4Credentials(request: RequestWithAwsConfig): Promise<AwsV4Config> {
  const awsv4 = request.awsv4config ? { ...request.awsv4config } : undefined;
  if (!awsv4) {
    return {};
  }

  if (isStrPresent(awsv4.profileName)) {
    try {
      const credentials = await lookupProfile(awsv4.profileName);
      awsv4.accessKeyId = credentials.accessKeyId;
      awsv4.secretAccessKey = credentials.secretAccessKey;
      awsv4.sessionToken = credentials.sessionToken;
    } catch {
      console.error('Failed to fetch credentials from AWS profile.');
    }
  }

  return awsv4;
}

function addAwsV4Interceptor(axiosInstance: AxiosInstance, request: RequestWithAwsConfig): void {
  if (!request.awsv4config) {
    console.warn('No Auth Config found!');
    return;
  }

  const awsv4 = request.awsv4config;
  if (!isStrPresent(awsv4.accessKeyId) || !isStrPresent(awsv4.secretAccessKey)) {
    console.warn('Required Auth Fields are not present');
    return;
  }

  const interceptor = aws4Interceptor({
    options: {
      region: awsv4.region,
      service: awsv4.service
    },
    credentials: {
      accessKeyId: awsv4.accessKeyId,
      secretAccessKey: awsv4.secretAccessKey,
      sessionToken: awsv4.sessionToken
    }
  });

  axiosInstance.interceptors.request.use((config) => {
    if ((config as { __skipAwsV4Sign?: boolean }).__skipAwsV4Sign) {
      return config;
    }
    return interceptor(config);
  });
}

export { addAwsV4Interceptor, resolveAwsV4Credentials };
