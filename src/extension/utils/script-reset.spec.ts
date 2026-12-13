import { afterEach, expect, it, vi } from 'vitest';
import type { ExtensionContext, Webview } from 'vscode';
import { setExtensionContext } from '../store/oauth2';
import { stateManager } from '../webview/state-manager';
import { runPreRequestScript, runPostResponseScript } from './script-runner';

vi.mock('../store/logs', () => ({ default: {}, LogLevel: {} }));
vi.mock('@usebruno/js', () => ({
  ScriptRuntime: class {
    async runRequestScript() {
      return { oauth2CredentialsToReset: ['client'], skipRequest: true };
    }
    async runResponseScript() {
      return { oauth2CredentialsToReset: ['client'], stopExecution: true, nextRequestName: 'other' };
    }
  },
  formatErrorWithContextV2: vi.fn()
}));

const context = {
  collectionUid: 'collection', collectionPath: '/', itemUid: 'item', requestUid: 'request',
  envVars: {}, runtimeVariables: {}, processEnvVars: {}
};
const makeRequest = () => ({ script: { req: 'test', res: 'test' }, oauth2Credentials: { credentialsId: 'client' } });

afterEach(() => {
  setExtensionContext(null);
  vi.restoreAllMocks();
});

it('clears only removed URLs when a new grant arrives during a script reset', async () => {
  const view = {} as Webview;
  vi.spyOn(stateManager, 'collectionWebviews').mockReturnValue([view]);
  const send = vi.spyOn(stateManager, 'sendTo').mockImplementation(() => undefined);
  const entry = (url: string, data: string) => ({ url, data, credentialsId: 'client' });
  let credentials = [entry('a', 'old'), entry('b', 'old')];
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const update = vi.fn(async () => {
    credentials = [];
    await pending;
  });
  setExtensionContext({ globalState: {
    get: () => [{ collectionUid: context.collectionUid, credentials }], update
  } } as unknown as ExtensionContext);
  const request = makeRequest();
  const result = runPreRequestScript(request, context);
  await vi.waitFor(() => expect(update).toHaveBeenCalled());
  credentials.push(entry('a', 'replacement'));
  release();
  await expect(result).resolves.toMatchObject({ success: true, skipRequest: true });
  expect(request.oauth2Credentials).toBeNull();
  expect(send).toHaveBeenCalledExactlyOnceWith(view, 'main:credentials-clear', {
    collectionUid: context.collectionUid, credentialsId: 'client', url: 'b'
  });
});

it('retains script decisions alongside the persistence error', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  setExtensionContext({ globalState: {
    get: (): unknown[] => [], update: async () => { throw new Error('write failed'); }
  } } as unknown as ExtensionContext);
  const failed = { success: false, error: 'Unable to clear OAuth2 credentials' };
  await expect(runPreRequestScript(makeRequest(), context)).resolves.toMatchObject({ ...failed, skipRequest: true });
  await expect(runPostResponseScript(makeRequest(), {}, context)).resolves.toMatchObject({
    ...failed, stopExecution: true, nextRequestName: 'other'
  });
});
