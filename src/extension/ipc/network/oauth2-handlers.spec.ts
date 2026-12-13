import { afterEach, expect, it, vi } from 'vitest';
import type { Webview } from 'vscode';
import { stateManager } from '../../webview/state-manager';
import { OAuth2AuthorizationError, oauth2Store } from '../../utils/oauth2';
import { publishOAuth2Update, registerOAuth2Handlers } from './oauth2-handlers';
import { clearCurrentWebview, clearHandlers, handleInvoke, setCurrentWebview } from '../handlers';

vi.mock('../../utils/script-runner', () => ({
  runPreRequestScript: async () => ({ success: true }),
  runOnFailHandler: vi.fn()
}));

const key = { collectionUid: 'collection', url: 'https://token.test', credentialsId: 'client' };
const debugInfo = { data: [{ request: 'private' }] };
const open = (collectionUid?: string) => {
  const postMessage = vi.fn();
  const view = { postMessage } as unknown as Webview;
  stateManager.addWebview(view);
  stateManager.sendTo(view, 'main:set-view', { collectionUid });
  postMessage.mockClear();

  return { view, postMessage };
};

afterEach(() => {
  clearCurrentWebview();
  clearHandlers();
  stateManager.dispose();
  vi.restoreAllMocks();
});

it.each([true, false])('publishes the latest stored token only to its collection (late success=%s)', (success) => {
  const origin = open(key.collectionUid);
  const peer = open(key.collectionUid);
  const other = open('other');
  const unassigned = open();
  const removed = open(key.collectionUid);
  stateManager.removeWebview(removed.view);
  const current = { access_token: 'new' };
  const read = vi.spyOn(oauth2Store, 'getCredentialsForCollection').mockReturnValue(current);
  publishOAuth2Update(origin.view, {
    ...key, debugInfo, ...(success ? { credentials: { access_token: 'old' } }
      : { credentials: null, credentialsRetained: false, error: 'invalid_grant' })
  });
  expect(read).toHaveBeenCalledWith(key);
  const state = { ...key, itemUid: undefined, folderUid: null, credentials: current, credentialsRetained: false };
  expect(peer.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'event', channel: 'main:credentials-update', args: [state] });
  expect(origin.postMessage).toHaveBeenCalledExactlyOnceWith({
    type: 'event', channel: 'main:credentials-update', args: [{ ...state, debugInfo, error: success ? undefined : 'invalid_grant' }]
  });
  expect(other.postMessage).not.toHaveBeenCalled();
  expect(unassigned.postMessage).not.toHaveBeenCalled();
  expect(removed.postMessage).not.toHaveBeenCalled();
});

it('publishes implicit-grant credentials even without exchange diagnostics', () => {
  const origin = open(key.collectionUid);
  const credentials = { access_token: 'implicit' };
  vi.spyOn(oauth2Store, 'getCredentialsForCollection').mockReturnValue(credentials);
  publishOAuth2Update(origin.view, { ...key, credentials });
  expect(origin.postMessage.mock.calls[0][0].args[0]).toMatchObject({ credentials, credentialsRetained: false });
});

it('keeps diagnostics private and clears only on explicit invalidation', () => {
  const origin = open(key.collectionUid);
  const peer = open(key.collectionUid);
  const read = vi.spyOn(oauth2Store, 'getCredentialsForCollection').mockReturnValue(null);
  publishOAuth2Update(origin.view, { ...key, error: 'timeout', credentialsRetained: true });
  expect(read).not.toHaveBeenCalled();
  expect(origin.postMessage.mock.calls[0][0].args[0]).toMatchObject({ error: 'timeout', credentialsRetained: true });
  expect(peer.postMessage).not.toHaveBeenCalled();
  publishOAuth2Update(origin.view, { ...key, credentials: { access_token: 'late' }, debugInfo });
  expect(peer.postMessage).not.toHaveBeenCalled();
  publishOAuth2Update(null, { ...key, credentials: null, credentialsRetained: false, error: 'invalid_grant' });
  expect(peer.postMessage.mock.calls[0][0].args[0]).toEqual({
    ...key, itemUid: undefined, folderUid: null, credentialsRetained: false, credentials: null
  });
});

it('publishes a successful manual clear to the collection without exchange diagnostics', async () => {
  const origin = open(key.collectionUid);
  const peer = open(key.collectionUid);
  const other = open('other');
  const clear = vi.spyOn(oauth2Store, 'clearCredentialsForCollection').mockReturnValue({ collectionUid: key.collectionUid });
  vi.spyOn(oauth2Store, 'getCredentialsForCollection').mockReturnValue(null);
  registerOAuth2Handlers();
  await handleInvoke('clear-oauth2-cache', [key.collectionUid, key.url, key.credentialsId]);
  expect(clear).toHaveBeenCalledWith(key);
  const event = { type: 'event', channel: 'main:credentials-update', args: [{
    ...key, itemUid: undefined, folderUid: null, credentialsRetained: false, credentials: null
  }] };
  expect(origin.postMessage).toHaveBeenCalledExactlyOnceWith(event);
  expect(peer.postMessage).toHaveBeenCalledExactlyOnceWith(event);
  expect(other.postMessage).not.toHaveBeenCalled();
});

it('keeps peer credentials when the host fails to clear its cache', async () => {
  const peer = open(key.collectionUid);
  vi.spyOn(oauth2Store, 'clearCredentialsForCollection').mockReturnValue(undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  registerOAuth2Handlers();
  await expect(handleInvoke('clear-oauth2-cache', [key.collectionUid, key.url, key.credentialsId]))
    .rejects.toThrow('Unable to clear OAuth2 credentials');
  expect(peer.postMessage).not.toHaveBeenCalled();
});

it('keeps failed folder-run refresh and browser diagnostics on the initiating view', async () => {
  const { default: registerNetworkIpc } = await import('./index');
  const oauth = await import('./oauth2-handlers');
  const origin = open(key.collectionUid);
  const peer = open(key.collectionUid);
  const diagnostics = { data: [
    { response: { status: 400, data: { error: 'invalid_grant' } } },
    { response: { status: '-', statusText: 'Authorization was cancelled by user' } }
  ] };
  vi.spyOn(oauth2Store, 'getCredentialsForCollection').mockReturnValue(null);
  vi.spyOn(oauth, 'applyOAuth2ToRequest').mockRejectedValue(new OAuth2AuthorizationError({
    ...key, credentials: null, credentialsRetained: false, error: 'Authorization was cancelled by user', debugInfo: diagnostics
  }));
  const item = { uid: 'run-item', type: 'http-request', name: 'Test', request: {
    url: 'https://api.test', method: 'GET', auth: { mode: 'oauth2', oauth2: { grantType: 'authorization_code' } }
  } };
  const folder = { uid: 'folder', items: [item] };
  registerNetworkIpc();
  setCurrentWebview(origin.view);
  await handleInvoke('renderer:run-collection-folder', [folder, { uid: key.collectionUid, pathname: '/collection', items: [folder] }, null, false]);
  setCurrentWebview(peer.view);
  await vi.waitFor(() => expect(origin.postMessage).toHaveBeenCalledWith({
    type: 'event', channel: 'main:credentials-update', args: [expect.objectContaining({
      ...key, itemUid: item.uid, debugInfo: diagnostics, error: 'Authorization was cancelled by user'
    })]
  }));
  expect(peer.postMessage.mock.calls[0][0].args[0]).not.toHaveProperty('debugInfo');
});
