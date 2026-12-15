import { afterEach, expect, it, vi } from 'vitest';
import type { ExtensionContext, Webview } from 'vscode';
import { ScriptRuntime, TestRuntime, VarsRuntime } from '@usebruno/js';
import { clearHandlers, setMessageSender } from '../ipc/handlers';
import { getRuntimeVariables, setRuntimeVariables, clearRuntimeVariables } from '../store/runtime-variables';
import { setExtensionContext } from '../store/oauth2';
import { oauth2Store } from './oauth2';
import { stateManager } from '../webview/state-manager';
import { runPreRequestScript, runPostResponseScript, runTests, runAssertions, runPostResponseVars } from './script-runner';

vi.mock('../store/logs', () => ({ default: {}, LogLevel: {} }));
vi.mock('@usebruno/js', () => ({
  VarsRuntime: class { runPostResponseVars() { return {}; } },
  TestRuntime: class { async runTests() { return { results: [] as unknown[] }; } },
  AssertRuntime: class { runAssertions() { return [{ uid: 'assertion' }]; } },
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
  clearHandlers();
  clearRuntimeVariables(context.collectionUid);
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
  const replacement = { access_token: 'replacement' };
  vi.spyOn(oauth2Store, 'getCredentialsForCollection').mockImplementation(({ url }) => url === 'a' ? replacement : null);
  const request = makeRequest();
  const sendEvent = vi.fn();
  const phaseResults = [{ uid: 'phase', description: 'checked', passed: true }];
  vi.spyOn(ScriptRuntime.prototype, 'runRequestScript').mockResolvedValueOnce({
    results: phaseResults, oauth2CredentialsToReset: ['client'], skipRequest: true
  } as unknown as Awaited<ReturnType<ScriptRuntime['runRequestScript']>>);
  const result = runPreRequestScript(request, { ...context, sendEvent });
  await vi.waitFor(() => expect(update).toHaveBeenCalled());
  credentials.push(entry('a', 'replacement'));
  release();
  await expect(result).resolves.toMatchObject({ success: true, skipRequest: true });
  expect(request.oauth2Credentials).toBeNull();
  expect(sendEvent).toHaveBeenCalledWith('main:pre-request-test-results', {
    results: phaseResults, requestUid: context.requestUid, collectionUid: context.collectionUid, itemUid: context.itemUid
  });
  expect(send).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenCalledWith(view, 'main:credentials-clear', {
    collectionUid: context.collectionUid, credentialsId: 'client', url: 'b'
  });
  expect(send).toHaveBeenCalledWith(view, 'main:credentials-update', {
    collectionUid: context.collectionUid, credentialsId: 'client', url: 'a',
    credentials: replacement, credentialsRetained: false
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
    ...failed, resetError: failed.error, stopExecution: true, nextRequestName: 'other'
  });
});

it.each([false, true])('discards late script effects after cancellation (partial error=%s)', async (failed) => {
  const stopped = new AbortController();
  const send = vi.fn();
  const update = vi.fn();
  setExtensionContext({ globalState: { get: (): unknown[] => [], update } } as unknown as ExtensionContext);
  setMessageSender(send);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const old = {
    runtimeVariables: { value: 'old' }, envVariables: { value: 'old' },
    results: [{ uid: 'old' }], oauth2CredentialsToReset: ['client']
  };
  vi.spyOn(ScriptRuntime.prototype, 'runRequestScript').mockImplementationOnce(async () => {
    await pending;
    if (failed) throw Object.assign(new Error('late error'), { partialResults: old });
    return old as unknown as Awaited<ReturnType<ScriptRuntime['runRequestScript']>>;
  });
  const result = runPreRequestScript(makeRequest(), { ...context, signal: stopped.signal });
  stopped.abort();
  setRuntimeVariables(context.collectionUid, { value: 'retry' });
  release();
  await result;
  expect(getRuntimeVariables(context.collectionUid)).toEqual({ value: 'retry' });
  expect(send).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
});

it('reconciles an in-flight clear without resetting the next grant or publishing late tests', async () => {
  const stopped = new AbortController();
  const send = vi.fn();
  setMessageSender(send);
  const view = {} as Webview;
  vi.spyOn(stateManager, 'collectionWebviews').mockReturnValue([view]);
  const notify = vi.spyOn(stateManager, 'sendTo').mockImplementation(() => undefined);
  const update = vi.fn(async () => { stopped.abort(); });
  setExtensionContext({ globalState: { get: (): unknown[] => [], update } } as unknown as ExtensionContext);
  vi.spyOn(ScriptRuntime.prototype, 'runRequestScript').mockResolvedValueOnce({
    results: [{ uid: 'old' }], oauth2CredentialsToReset: ['client', 'other']
  } as unknown as Awaited<ReturnType<ScriptRuntime['runRequestScript']>>);
  await runPreRequestScript(makeRequest(), { ...context, signal: stopped.signal });
  expect(update).toHaveBeenCalledTimes(1);
  expect(notify).toHaveBeenCalledExactlyOnceWith(view, 'main:credentials-clear', {
    collectionUid: context.collectionUid, credentialsId: 'client', url: undefined
  });
  expect(send.mock.calls.some(([channel]) => channel === 'main:pre-request-test-results')).toBe(false);
});

it.each([true, false])('suppresses late test results on cancellation (throws=%s)', async (failed) => {
  const stopped = new AbortController();
  const send = vi.fn();
  setMessageSender(send);
  vi.spyOn(TestRuntime.prototype, 'runTests').mockImplementationOnce(async () => {
    stopped.abort();
    const late = { runtimeVariables: { value: 'old' }, results: [{ uid: 'late' }] };
    if (failed) throw Object.assign(new Error('late'), { partialResults: late });
    return late as unknown as Awaited<ReturnType<TestRuntime['runTests']>>;
  });
  await runTests({ tests: 'test' }, {}, { ...context, signal: stopped.signal });
  expect(send).not.toHaveBeenCalled();
  expect(getRuntimeVariables(context.collectionUid)).toEqual({});
});


it.each([false, true])('sends test results only to the captured editor (throws=%s)', async (failed) => {
  const otherEditor = vi.fn();
  const sendEvent = vi.fn();
  setMessageSender(otherEditor);
  const results = [{ uid: 'test' }];
  vi.spyOn(TestRuntime.prototype, 'runTests').mockImplementationOnce(async () => {
    if (failed) throw Object.assign(new Error('test failed'), { partialResults: { results } });
    return { results } as unknown as Awaited<ReturnType<TestRuntime['runTests']>>;
  });
  await runTests({ tests: 'test' }, {}, { ...context, sendEvent, standalone: true });
  expect(sendEvent).toHaveBeenCalledExactlyOnceWith('main:test-results', expect.objectContaining({
    requestUid: context.requestUid, itemUid: context.itemUid, standalone: true,
    results: expect.arrayContaining(results)
  }));
  expect(otherEditor).not.toHaveBeenCalledWith('main:test-results', expect.anything());
});

it('sends assertion results only to the captured editor', () => {
  const otherEditor = vi.fn();
  const sendEvent = vi.fn();
  setMessageSender(otherEditor);
  runAssertions({ assertions: [{ lhsExpr: 'res.status' }] }, {}, { ...context, sendEvent, standalone: true });
  expect(sendEvent).toHaveBeenCalledExactlyOnceWith('main:assertion-results', expect.objectContaining({
    requestUid: context.requestUid, itemUid: context.itemUid, standalone: true, results: [{ uid: 'assertion' }]
  }));
  expect(otherEditor).not.toHaveBeenCalled();
});

it('broadcasts shared changes but asks only the originating editor to persist its environment', async () => {
  const sendEvent = vi.fn();
  const broadcast = vi.fn();
  setMessageSender(broadcast);
  const envVariables = { value: 'updated' };
  vi.spyOn(ScriptRuntime.prototype, 'runRequestScript').mockResolvedValueOnce({
    envVariables
  } as unknown as Awaited<ReturnType<ScriptRuntime['runRequestScript']>>);
  await runPreRequestScript(makeRequest(), { ...context, sendEvent, environmentUid: 'original' });
  expect(sendEvent).toHaveBeenCalledExactlyOnceWith('main:persistent-env-variables-update', {
    collectionUid: context.collectionUid, environmentUid: 'original', persistentEnvVariables: envVariables
  });
  expect(broadcast).toHaveBeenCalledExactlyOnceWith('main:script-environment-update', expect.objectContaining({
    environmentUid: 'original', envVariables
  }));
});

it.each([true, false])('delivers post-response variable errors to the script sender (throws=%s)', (throws) => {
  const sendEvent = vi.fn();
  const otherEditor = vi.fn();
  setMessageSender(otherEditor);
  vi.spyOn(VarsRuntime.prototype, 'runPostResponseVars').mockImplementationOnce(() => {
    if (throws) {
      throw new Error('bad expression');
    }

    return { error: 'bad expression' };
  });
  runPostResponseVars({ vars: { res: [{}] } }, {}, { ...context, sendEvent });
  expect(sendEvent).toHaveBeenCalledExactlyOnceWith('main:display-error', { message: 'bad expression' });
  expect(otherEditor).not.toHaveBeenCalledWith('main:display-error', expect.anything());
});
