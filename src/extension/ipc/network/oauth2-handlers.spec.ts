import { afterEach, expect, it, vi } from 'vitest';
import type { Webview } from 'vscode';
import { stateManager } from '../../webview/state-manager';
import { oauth2Store } from '../../utils/oauth2';
import { publishOAuth2Update, registerOAuth2Handlers } from './oauth2-handlers';
import { handleInvoke } from '../handlers';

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
  const clear = vi.spyOn(oauth2Store, 'clearCredentialsForCollection').mockImplementation(() => undefined);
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
