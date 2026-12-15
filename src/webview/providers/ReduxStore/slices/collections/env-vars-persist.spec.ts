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

test.each([ENVIRONMENT_UID, null, 'removed'])('keeps script updates tied to the original environment (%s)', async (environmentUid) => {
  const { default: reducer, scriptEnvironmentUpdateEvent } = await import('./index');
  const state = makeState([]);
  const collection = state.collections.collections[0];
  collection.activeEnvironmentUid = uuid();
  collection.environments.push({ uid: collection.activeEnvironmentUid, name: 'Other', variables: [envVar('token', 'unchanged')] });
  const identity = { collectionUid: COLLECTION_UID, environmentUid };
  const envVariables = { token: 'updated' };
  const next = reducer(state.collections, scriptEnvironmentUpdateEvent({ ...identity, envVariables, runtimeVariables: {} }));
  const [original, other] = next.collections[0].environments;
  expect(other.variables[0].value).toBe('unchanged');
  await mergeAndPersistEnvironment({ ...identity, persistentEnvVariables: envVariables })(vi.fn(), () => ({ collections: next }));
  if (environmentUid === ENVIRONMENT_UID) {
    expect(original.variables[0].value).toBe('updated');
    expect(invoke).toHaveBeenCalledExactlyOnceWith('renderer:save-environment', collection.pathname, expect.objectContaining({
      uid: ENVIRONMENT_UID, variables: [expect.objectContaining({ value: 'updated' })]
    }));
  } else {
    expect(original.variables).toEqual([]);
    expect(invoke).not.toHaveBeenCalled();
  }
});

test.each(['unchanged', 'message-edit', 'environment', 'imports', 'global-environment'])('guards a delayed sample against %s', async (change) => {
  const { generateGrpcSampleForRequest } = await import('./actions');
  const item = { uid: 'grpc', type: 'grpc-request', request: { url: 'grpc://test', method: '/test', protoPath: 'service.proto',
    body: { mode: 'grpc', grpc: [{ name: 'first', content: '{}' }, { name: 'second', content: '{"a":1}' }] } } };
  const originalCollection = { uid: COLLECTION_UID, pathname: '/collection', items: [item], environments: [],
    brunoConfig: { protobuf: { importPaths: [] } }, activeEnvironmentUid: null };
  let state: any = { collections: { collections: [originalCollection] }, globalEnvironments: { globalEnvironments: [], activeGlobalEnvironmentUid: null } };
  let finish!: (value: unknown) => void;
  invoke.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const dispatch = vi.fn();
  const pending = generateGrpcSampleForRequest(item as any, COLLECTION_UID, '/test', '{}', 0)(dispatch, () => state);
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('grpc:generate-sample-message', expect.anything()));
  if (change === 'global-environment') {
    state = { ...state, globalEnvironments: { ...state.globalEnvironments, activeGlobalEnvironmentUid: 'other' } };
  } else if (change !== 'unchanged') {
    const next = { ...originalCollection };
    if (change === 'message-edit') next.items = [{ ...item, request: { ...item.request, body: { mode: 'grpc', grpc: [item.request.body.grpc[0], { name: 'second', content: 'new edit' }] } } }];
    if (change === 'environment') Object.assign(next, { activeEnvironmentUid: 'other' });
    if (change === 'imports') Object.assign(next, { brunoConfig: { protobuf: { importPaths: [{ path: 'other', enabled: true }] } } });
    state = { ...state, collections: { collections: [next] } };
  }
  finish({ success: true, message: '{"generated":true}' });
  if (change === 'unchanged') {
    await expect(pending).resolves.toMatchObject({ success: true });
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ payload: {
      collectionUid: COLLECTION_UID, itemUid: 'grpc',
      content: [{ name: 'first', content: '{"generated":true}' }, { name: 'second', content: '{"a":1}' }]
    } }));
  } else {
    await expect(pending).resolves.toMatchObject({ success: false, error: expect.stringContaining('changed') });
    expect(dispatch).not.toHaveBeenCalled();
  }
});
