import { describe, test, expect, vi, beforeEach } from 'vitest';

vi.mock('vscode', () => ({}));

const { mergeAndPersistEnvironment } = await import('./actions');
const { uuid } = await import('../../../../utils/common/index');

const invoke = vi.fn().mockResolvedValue(undefined);

beforeEach(() => {
  invoke.mockClear();
  (globalThis as any).window = { ipcRenderer: { invoke } };
});

const envVar = (name: string, value: unknown, extra: Record<string, unknown> = {}) => ({
  uid: uuid(),
  name,
  value,
  type: 'text',
  enabled: true,
  secret: false,
  ...extra
});

// environmentSchema validates the uid length, so use real uids.
const COLLECTION_UID = uuid();
const ENVIRONMENT_UID = uuid();

function makeState(variables: any[]): any {
  return {
    collections: {
      collections: [{
        uid: COLLECTION_UID,
        name: 'My Collection',
        pathname: '/collections/my-collection',
        items: [],
        activeEnvironmentUid: ENVIRONMENT_UID,
        environments: [{ uid: ENVIRONMENT_UID, name: 'Local', variables }],
        brunoConfig: {}
      }]
    }
  };
}

async function persist(variables: any[], persistentEnvVariables: Record<string, unknown>) {
  const getState = () => makeState(variables);
  await mergeAndPersistEnvironment({ persistentEnvVariables, collectionUid: COLLECTION_UID } as any)(vi.fn(), getState);

  const call = invoke.mock.calls.find(([channel]) => channel === 'renderer:save-environment');
  expect(call, 'expected the environment to be saved').toBeDefined();
  return call![2].variables as any[];
}

describe('script-written env vars are persisted without the __name__ metadata key', () => {
  test('a script that sets a var does not materialize __name__', async () => {
    const saved = await persist(
      [envVar('seed', 'SEED')],
      { seed: 'SEED', envTok: 'ENVVAL', __name__: 'Local' }
    );

    expect(saved.map((v) => v.name).sort()).toEqual(['envTok', 'seed']);
    expect(saved.find((v) => v.name === 'envTok')?.value).toBe('ENVVAL');
  });

  test('a script that deletes every env var leaves the file empty, not holding __name__', async () => {
    const saved = await persist([], { __name__: 'Local' });
    expect(saved).toEqual([]);
  });

  test('deletions still reach disk while other vars are written', async () => {
    const saved = await persist([], { envTok: 'ENVVAL', __name__: 'Local' });
    expect(saved.map((v) => v.name)).toEqual(['envTok']);
  });

  test('data types of script-written values still round-trip', async () => {
    const saved = await persist([], { timeout: 30, flag: true, __name__: 'Local' });

    expect(saved.find((v) => v.name === 'timeout')).toMatchObject({ value: 30, dataType: 'number' });
    expect(saved.find((v) => v.name === 'flag')).toMatchObject({ value: true, dataType: 'boolean' });
    expect(saved.find((v) => v.name === '__name__')).toBeUndefined();
  });
});

const sampleChanges = [
  'unchanged', 'message-edit', 'environment', 'imports', 'global-environment',
  'sibling-response', 'inactive-global-edit', 'active-global-edit', 'runtime', 'folder-auth', 'move',
  'disabled-import', 'pathname', 'timeline', 'removed'
] as const;

test.each(['local', 'reflection'])('guards delayed %s samples by source inputs', async (mode) => {
  const { generateGrpcSampleForRequest } = await import('./actions');
  for (const change of sampleChanges) {
    invoke.mockClear();
    const item = { uid: 'grpc', type: 'grpc-request', request: { url: 'grpc://test', method: '/test',
      ...(mode === 'local' ? { protoPath: 'service.proto' } : {}),
      body: { mode: 'grpc', grpc: [{ name: 'first', content: '{}' }, { name: 'second', content: '{"a":1}' }] } } };
    const folder = { uid: 'folder', type: 'folder', root: { request: { auth: { mode: 'none' } } }, items: [item] };
    const sibling = { uid: 'sibling', type: 'grpc-request', response: null };
    const originalCollection = { uid: COLLECTION_UID, pathname: '/collection', items: [folder, sibling],
      environments: [{ uid: ENVIRONMENT_UID, variables: [envVar('url', 'original')] }],
      brunoConfig: { protobuf: { importPaths: [] } }, activeEnvironmentUid: ENVIRONMENT_UID, runtimeVariables: {} };
    const activeGlobal = { uid: 'active', variables: [envVar('global', 'original')] };
    const inactiveGlobal = { uid: 'inactive', variables: [envVar('unused', 'original')] };
    let state: any = { collections: { collections: [originalCollection] }, globalEnvironments: {
      globalEnvironments: [activeGlobal, inactiveGlobal], activeGlobalEnvironmentUid: 'active'
    } };
    let finish!: (value: unknown) => void;
    invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const dispatch = vi.fn();
    const pending = generateGrpcSampleForRequest(item as any, COLLECTION_UID, '/test', '{}', 0)(dispatch, () => state);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('grpc:generate-sample-message', expect.anything()));
    const payload = invoke.mock.calls[0][1];
    expect(payload.collection.items).toHaveLength(1);
    expect(payload.collection.items[0]).toMatchObject({ uid: 'folder', root: folder.root, items: [{ uid: 'grpc' }] });
    expect(payload.request.uid).toBe('grpc');
    const next: any = { ...originalCollection };
    const globalState = state.globalEnvironments;
    switch (change) {
      case 'message-edit':
        next.items = [{ ...folder, items: [{ ...item, request: { ...item.request, body: { mode: 'grpc', grpc: [item.request.body.grpc[0], { name: 'second', content: 'new edit' }] } } }] }, sibling];
        break;
      case 'environment': next.activeEnvironmentUid = 'other'; break;
      case 'imports': next.brunoConfig = { protobuf: { importPaths: [{ path: 'other', enabled: true }] } }; break;
      case 'disabled-import': next.brunoConfig = { protobuf: { importPaths: [{ path: 'other', enabled: false }] } }; break;
      case 'global-environment':
        state = { ...state, globalEnvironments: { ...globalState, activeGlobalEnvironmentUid: 'inactive' } }; break;
      case 'active-global-edit':
        state = { ...state, globalEnvironments: { ...globalState, globalEnvironments: [{ ...activeGlobal, variables: [envVar('global', 'edited')] }, inactiveGlobal] } }; break;
      case 'inactive-global-edit':
        state = { ...state, globalEnvironments: { ...globalState, globalEnvironments: [activeGlobal, { ...inactiveGlobal, variables: [envVar('unused', 'edited')] }] } }; break;
      case 'sibling-response': next.items = [folder, { ...sibling, response: { status: 0 } }]; break;
      case 'runtime': next.runtimeVariables = { token: 'changed' }; break;
      case 'folder-auth': next.items = [{ ...folder, root: { request: { auth: { mode: 'bearer', bearer: { token: 'new' } } } } }, sibling]; break;
      case 'move': next.items = [item, { ...folder, items: [] }, sibling]; break;
      case 'pathname': next.pathname = '/moved'; break;
      case 'timeline': next.timeline = [{ type: 'response' }]; break;
      case 'removed': next.items = [sibling]; break;
    }
    state = { ...state, collections: { collections: [next] } };
    finish({ success: true, message: '{"generated":true}' });
    const accepted = ['unchanged', 'sibling-response', 'inactive-global-edit', 'timeline'].includes(change) ||
      (mode === 'local' && ['environment', 'global-environment', 'active-global-edit', 'runtime', 'folder-auth', 'move', 'disabled-import'].includes(change));
    if (accepted) {
      await expect(pending, change).resolves.toMatchObject({ success: true });
      expect(dispatch, change).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ payload: {
        collectionUid: COLLECTION_UID, itemUid: 'grpc',
        content: [{ name: 'first', content: '{"generated":true}' }, { name: 'second', content: '{"a":1}' }]
      } }));
    } else {
      await expect(pending, change).resolves.toMatchObject({ success: false, error: expect.stringContaining('changed') });
      expect(dispatch, change).not.toHaveBeenCalled();
    }
  }
});

test('passes selected and cleared proto paths through Send and Generate Sample', async () => {
  const { default: reducer, updateRequestProtoPath } = await import('./index');
  const { sendRequest, generateGrpcSampleForRequest } = await import('./actions');
  const item = { uid: 'grpc', type: 'grpc-request', request: { url: 'grpc://test', method: '/test',
    protoPath: 'old.proto', body: { mode: 'grpc', grpc: [{ name: 'message', content: '{}' }] } } };
  let state = makeState([]);
  state.collections.collections[0].items = [item];
  state.globalEnvironments = { globalEnvironments: [], activeGlobalEnvironmentUid: null };
  state.tabs = { activeTabUid: item.uid };
  for (const protoPath of ['selected.proto', '']) {
    state = { ...state, collections: reducer(state.collections, updateRequestProtoPath({
      collectionUid: COLLECTION_UID, itemUid: item.uid, protoPath
    })) };
    const selected = state.collections.collections[0].items[0];
    expect(selected.draft.request.protoPath).toBe(protoPath);
    invoke.mockResolvedValueOnce({ success: true });
    await sendRequest(selected, COLLECTION_UID)(vi.fn(), () => state);
    expect(invoke).toHaveBeenCalledWith('grpc:start-connection', expect.objectContaining({
      request: expect.objectContaining({ request: expect.objectContaining({ protoPath }) })
    }));
    invoke.mockResolvedValueOnce({ success: true, message: '{}' });
    await generateGrpcSampleForRequest(selected, COLLECTION_UID, '/test', '{}', 0)(vi.fn(), () => state);
    expect(invoke).toHaveBeenCalledWith('grpc:generate-sample-message', expect.objectContaining({
      request: expect.objectContaining({ request: expect.objectContaining({ protoPath }) })
    }));
    invoke.mockClear();
  }
});

test('does not invoke sample discovery with inputs changed while prompting', async () => {
  const { generateGrpcSampleForRequest } = await import('./actions');
  const item = { uid: 'grpc', type: 'grpc-request', request: {
    url: 'grpc://{{?endpoint}}', method: '/test', body: { mode: 'grpc', grpc: [{ content: '{}' }] }
  } };
  let state = makeState([envVar('host', 'original')]);
  state.collections.collections[0].items = [item];
  state.globalEnvironments = { globalEnvironments: [], activeGlobalEnvironmentUid: null };
  let finish!: (value: Record<string, string>) => void;
  const prompt = vi.fn(() => new Promise<Record<string, string>>((resolve) => { finish = resolve; }));
  (globalThis as any).window.promptForVariables = prompt;
  const dispatch = vi.fn();
  const pending = generateGrpcSampleForRequest(item as any, COLLECTION_UID, '/test', '{}', 0)(dispatch, () => state);
  await vi.waitFor(() => expect(prompt).toHaveBeenCalledOnce());
  const previous = state.collections.collections[0];
  state = { ...state, collections: { collections: [{ ...previous, environments: [{
    ...previous.environments[0], variables: [envVar('host', 'changed')]
  }] }] } };
  finish({ endpoint: 'localhost:1' });
  await expect(pending).resolves.toMatchObject({ success: false, error: expect.stringContaining('changed') });
  expect(invoke).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
});

test('blank reflection URL settles without prompting or invoking discovery; local proto remains URL-free', async () => {
  const { generateGrpcSampleForRequest } = await import('./actions');
  const item = { uid: 'grpc', type: 'grpc-request', request: {
    url: '', method: '/test', body: { mode: 'grpc', grpc: [{ content: '{}' }] }
  } };
  const state = makeState([]);
  state.collections.collections[0].items = [item];
  state.collections.collections[0].brunoConfig = { clientCertificates: { certs: [{ domain: 'localhost' }] } };
  state.globalEnvironments = { globalEnvironments: [], activeGlobalEnvironmentUid: null };
  const prompt = vi.fn();
  (globalThis as any).window.promptForVariables = prompt;
  const dispatch = vi.fn();
  await expect(generateGrpcSampleForRequest(item as any, COLLECTION_UID, '/test', '{}', 0)(dispatch, () => state))
    .resolves.toMatchObject({ success: false, error: 'A reflection URL is required' });
  expect(prompt).not.toHaveBeenCalled();
  expect(invoke).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();

  const local = { ...item, request: { ...item.request, protoPath: 'service.proto' } };
  state.collections.collections[0].items = [local];
  invoke.mockResolvedValueOnce({ success: true, message: '{"sample":true}' });
  await expect(generateGrpcSampleForRequest(local as any, COLLECTION_UID, '/test', '{}', 0)(dispatch, () => state))
    .resolves.toMatchObject({ success: true, message: '{"sample":true}' });
  expect(prompt).not.toHaveBeenCalled();
  expect(invoke).toHaveBeenCalledExactlyOnceWith('grpc:generate-sample-message', expect.objectContaining({
    request: expect.objectContaining({ request: expect.objectContaining({ url: '', protoPath: 'service.proto' }) })
  }));
  expect(dispatch).toHaveBeenCalledOnce();
});

test('applies a pending sample after saving an unchanged draft', async () => {
  const { generateGrpcSampleForRequest } = await import('./actions');
  const request = { url: '', protoPath: 'test.proto', method: '/test', body: { mode: 'grpc', grpc: [{ content: '{}' }] } };
  const item = { uid: 'grpc', type: 'grpc-request', request, draft: { request: structuredClone(request) } };
  const state = makeState([]);
  state.collections.collections[0].items = [item];
  state.globalEnvironments = { globalEnvironments: [], activeGlobalEnvironmentUid: null };
  let finish!: (value: unknown) => void;
  invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const dispatch = vi.fn();
  const pending = generateGrpcSampleForRequest(item as any, COLLECTION_UID, '/test', '{}', 0)(dispatch, () => state);
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledOnce());
  state.collections.collections[0].items = [{ ...item, draft: undefined, request: structuredClone(item.draft.request) }];
  finish({ success: true, message: '{"generated":true}' });
  await expect(pending).resolves.toMatchObject({ success: true });
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    payload: { collectionUid: COLLECTION_UID, itemUid: 'grpc', content: [{ content: '{"generated":true}' }] }
  }));
});
