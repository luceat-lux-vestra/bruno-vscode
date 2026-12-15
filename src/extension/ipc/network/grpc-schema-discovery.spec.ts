import { beforeEach, expect, it, vi } from 'vitest';
import path from 'path';
import { mkdtemp, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { registerGrpcEventHandlers } from './grpc-event-handlers';

const { handlers, read, connect, discover, selected, sendEvent } = vi.hoisted(() => ({
  handlers: new Map<string, (args: unknown[]) => Promise<unknown>>(),
  discover: vi.fn(), read: vi.fn(), connect: vi.fn(), selected: vi.fn(), sendEvent: vi.fn()
}));

vi.mock('../handlers', () => ({ registerHandler: handlers.set.bind(handlers), sendToWebview: sendEvent }));
vi.mock('../../store/runtime-variables', () => ({ getRuntimeVariables: () => ({}) }));
vi.mock('../../store/preferences', () => ({ getPreferences: () => ({}) }));
vi.mock('../../utils/collection', () => ({ getEnvVars: () => ({}), getTreePathFromCollectionToItem: () => [] }));
vi.mock('./prepare-request', () => ({ setAuthHeaders: (item: unknown) => item, applyWsseHeader: vi.fn() }));
vi.mock('./interpolate-vars', () => ({ interpolateVars: vi.fn() }));
vi.mock('./cert-utils', () => ({ getCertsAndProxyConfig: read }));
vi.mock('@usebruno/requests', () => ({
  GrpcClient: class {
    methods = new Map<string, unknown>();
    startConnection(params: { request: { method: string } }) {
      selected(this.methods.get(params.request.method));

      return connect.call(this, params);
    }
    cancel = vi.fn();
    generateSampleMessage(_method: string, options: { methodMetadata?: unknown }) {
      return { success: true, message: options.methodMetadata };
    }
    async loadMethodsFromReflection() {
      const definition = await discover('reflection');
      this.methods.set('/test', definition);
      this.methods.set('/sibling', { ...definition, sibling: true });
      this.methods.set('/cached', definition);

      return [...this.methods.values()];
    }
    async loadMethodsFromProtoFile(filePath: string, includeDirs: string[]) {
      const definition = await discover('proto', filePath, includeDirs);
      this.methods.set('/test', definition);
      this.methods.set('/sibling', { ...definition, sibling: true });
      this.methods.set('/cached', definition);

      return [...this.methods.values()];
    }
  }
}));

beforeEach(() => {
  vi.clearAllMocks();
  discover.mockReset().mockResolvedValue({ version: 'default' });
  registerGrpcEventHandlers();
});

it.each(['reflection', 'proto'])('does not dispatch a superseded streaming call after %s discovery', async (mode) => {
  const start = handlers.get('grpc:start-connection')!;
  const params = {
    request: { uid: 'tab', request: {
      url: 'grpc://test', method: '/test', methodType: 'bidi-streaming',
      protoPath: mode === 'proto' ? 'test.proto' : undefined
    } },
    collection: { uid: 'collection', pathname: '/collection' }
  };
  read.mockResolvedValue({ httpsAgentRequestFields: {} });
  let finish!: () => void;
  discover.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve({ version: 'old' }); }))
    .mockResolvedValueOnce({ version: 'new' });
  const old = start([params]);
  await vi.waitFor(() => expect(discover.mock.calls[0]?.[0]).toBe(mode));
  try {
    await expect(start([params])).resolves.toEqual({ success: true });
  } finally {
    finish();
  }
  await expect(old).resolves.toEqual({ success: false });
  expect(connect).toHaveBeenCalledOnce();
  expect(selected).toHaveBeenCalledExactlyOnceWith({ version: 'new' });
});

it('stops a cancelled unary call at the shared client send hook', async () => {
  const start = handlers.get('grpc:start-connection')!;
  const cancel = handlers.get('grpc:cancel-request')!;
  read.mockResolvedValueOnce({ httpsAgentRequestFields: {} });
  const sent = vi.fn();
  connect.mockImplementationOnce(async ({ onBeforeMessageSend }) => {
    await cancel([{ requestId: 'tab' }]);
    onBeforeMessageSend();
    sent();
  });
  const request = { uid: 'tab', request: { url: 'grpc://test', method: '/cached' } };
  await expect(start([{ request, collection: { uid: 'collection' } }])).resolves.toEqual({ success: false });
  expect(sent).not.toHaveBeenCalled();
});

it.each(['reflection', 'proto'])('resolves siblings only from the same %s source', async (mode) => {
  const start = handlers.get('grpc:start-connection')!;
  const params = (method: string, source: string) => ({
    request: { uid: 'tab', request: {
      url: mode === 'reflection' ? 'grpc://' + source : 'grpc://test',
      method, protoPath: mode === 'proto' ? source + '.proto' : undefined
    } },
    collection: { uid: 'collection', pathname: '/collection' }
  });
  read.mockResolvedValue({ httpsAgentRequestFields: {} });
  discover.mockImplementation(async (kind, filePath) => ({
    version: kind === 'proto' ? path.basename(filePath, '.proto') :
      (discover.mock.calls.length === 1 ? 'first' : 'second')
  }));
  for (const [method, source] of [
    ['/test', 'first'], ['/sibling', 'first'], ['/sibling', 'second'], ['/test', 'second'], ['/test', 'first']
  ]) {
    await expect(start([params(method, source)])).resolves.toEqual({ success: true });
  }
  expect(discover).toHaveBeenCalledTimes(mode === 'proto' ? 5 : 2);
  expect(selected.mock.calls.map(([definition]) => definition.version))
    .toEqual(['first', 'first', 'second', 'second', 'first']);
  expect(selected.mock.calls.map(([definition]) => definition.sibling ?? false))
    .toEqual([false, true, true, false, false]);
});

it.each(['reflection', 'proto'])('preserves newer explicit %s refresh while startup discovery is pending', async (mode) => {
  const start = handlers.get('grpc:start-connection')!;
  const refresh = handlers.get(mode === 'proto' ? 'grpc:load-methods-proto' : 'grpc:load-methods-reflection')!;
  const params = {
    request: { uid: 'tab', request: {
      url: 'grpc://test', method: '/test', protoPath: mode === 'proto' ? 'test.proto' : undefined
    } },
    collection: { uid: 'collection', pathname: '/collection' }
  };
  read.mockResolvedValue({ httpsAgentRequestFields: {} });
  let finish!: () => void;
  discover.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve({ version: 'old' }); }))
    .mockResolvedValueOnce({ version: 'new' });
  const pending = start([params]);
  await vi.waitFor(() => expect(discover).toHaveBeenCalledOnce());
  try {
    await expect(refresh([mode === 'proto' ? { filePath: '/collection/test.proto' } : params]))
      .resolves.toMatchObject({ success: true });
  } finally {
    finish();
  }
  await expect(pending).resolves.toEqual({ success: true });
  expect(selected).toHaveBeenCalledExactlyOnceWith({ version: 'new' });
  expect(discover).toHaveBeenCalledTimes(2);
});

it('preserves ordered proto import directories on every load', async () => {
  const start = handlers.get('grpc:start-connection')!;
  const refresh = handlers.get('grpc:load-methods-proto')!;
  const pathname = path.resolve('collection');
  const filePath = path.join(pathname, 'test.proto');
  const config = (dirs: string[]) => ({
    request: { uid: 'tab', request: { url: 'grpc://test', method: '/test', protoPath: 'test.proto' } },
    collection: { uid: 'collection', pathname, brunoConfig: { protobuf: {
      importPaths: [...dirs.map((dir) => ({ path: dir, enabled: true })),
        { path: '', enabled: true }, { path: '   ', enabled: true }, { enabled: true },
        { path: 42, enabled: true }, null, { path: 'disabled', enabled: false }]
    } } }
  });
  const first = ['one', 'two'].map((dir) => path.join(pathname, dir));
  const second = [...first].reverse();
  read.mockResolvedValue({ httpsAgentRequestFields: {} });
  discover.mockImplementation(async (_mode, _file, dirs) => ({ version: dirs[0] === first[0] ? 'first' : 'second' }));
  await expect(refresh([{ filePath, includeDirs: ['', ...first, '   ', null, 42] }])).resolves.toMatchObject({ success: true });
  await expect(start([config(['one', 'two'])])).resolves.toEqual({ success: true });
  await expect(start([config(['two', 'one'])])).resolves.toEqual({ success: true });
  expect(selected.mock.calls.map(([definition]) => definition.version)).toEqual(['first', 'second']);
  expect(discover.mock.calls).toEqual([['proto', filePath, first], ['proto', filePath, first], ['proto', filePath, second]]);
  await expect(start([config(['one', 'two'])])).resolves.toEqual({ success: true });
  expect(discover).toHaveBeenLastCalledWith('proto', filePath, first);
  const sample = handlers.get('grpc:generate-sample-message')!;
  await expect(sample([{ ...config(['one', 'two']), methodPath: '/test' }])).resolves.toMatchObject({ success: true });
  expect(discover).toHaveBeenLastCalledWith('proto', filePath, first);
});

it.each(['reflection', 'proto'])('returns winning %s descriptors after out-of-order refreshes', async (mode) => {
  const refresh = handlers.get(mode === 'proto' ? 'grpc:load-methods-proto' : 'grpc:load-methods-reflection')!;
  const params = mode === 'proto' ? { filePath: path.resolve('test.proto') } : {
    request: { uid: 'tab', request: { url: 'grpc://test' } }, collection: { uid: 'collection' }
  };
  read.mockResolvedValue({ httpsAgentRequestFields: {} });
  let finish!: () => void;
  discover.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve({ version: 'old' }); }))
    .mockResolvedValueOnce({ version: 'new' });
  const pending = refresh([params]);
  await vi.waitFor(() => expect(discover).toHaveBeenCalledOnce());
  const newer = await refresh([params]);
  finish();
  expect(newer).toMatchObject({ success: true, methods: [{ version: 'new' }, { version: 'new' }, { version: 'new' }] });
  await expect(pending).resolves.toEqual(newer);
});

it('returns cached methods on failed reflection refresh only for the exact resolved source', async () => {
  const refresh = handlers.get('grpc:load-methods-reflection')!;
  const params = (url: string, token: string) => ({
    request: { uid: 'tab', request: { url, headers: [{ name: 'Authorization', value: token, enabled: true }] } },
    collection: { uid: 'collection' }, refresh: true
  });
  read.mockResolvedValue({ httpsAgentRequestFields: {} });
  discover.mockResolvedValueOnce({ version: 'previous' });
  const original = await refresh([params('grpc://test', 'first')]) as { sourceId: string };
  expect(original).toMatchObject({ success: true, sourceId: expect.any(String) });
  discover.mockRejectedValue(new Error('offline'));
  await expect(refresh([params('grpc://test', 'first')])).resolves.toMatchObject({
    success: false, sourceId: original.sourceId, error: 'offline', methods: [{ version: 'previous' }, { version: 'previous' }, { version: 'previous' }]
  });
  await expect(refresh([params('grpc://other', 'first')])).resolves.toEqual({
    success: false, error: 'offline', sourceId: expect.not.stringMatching(original.sourceId)
  });
  await expect(refresh([params('grpc://test', 'second')])).resolves.toEqual({
    success: false, error: 'offline', sourceId: expect.not.stringMatching(original.sourceId)
  });
  read.mockResolvedValue({ httpsAgentRequestFields: { rejectUnauthorized: false } });
  await expect(refresh([params('grpc://test', 'first')])).resolves.toEqual({
    success: false, error: 'offline', sourceId: expect.not.stringMatching(original.sourceId)
  });
});

it('settles a cancelled Send while reflection discovery is still pending and never publishes its late result', async () => {
  const start = handlers.get('grpc:start-connection')!;
  const cancel = handlers.get('grpc:cancel-request')!;
  const refresh = handlers.get('grpc:load-methods-reflection')!;
  const params = { request: { uid: 'tab', request: { url: 'grpc://test', method: '/test' } },
    collection: { uid: 'collection' } };
  read.mockResolvedValue({ httpsAgentRequestFields: {} });
  let finish!: (value: unknown) => void;
  discover.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const pending = start([params]);
  await vi.waitFor(() => expect(discover).toHaveBeenCalledOnce());
  try {
    await cancel([{ requestId: 'tab' }]);
    await expect(pending).resolves.toEqual({ success: false });
    expect(connect).not.toHaveBeenCalled();
  } finally {
    finish({ version: 'obsolete' });
  }
  discover.mockResolvedValueOnce({ version: 'current' });
  await expect(refresh([{ ...params, refresh: false }])).resolves.toMatchObject({
    success: true, methods: [{ version: 'current' }, { version: 'current', sibling: true }, { version: 'current' }]
  });
  expect(discover).toHaveBeenCalledTimes(2);
});

it('preserves the order of case-insensitive reflection header collisions', async () => {
  const refresh = handlers.get('grpc:load-methods-reflection')!;
  const headers = [{ name: 'User-Agent', value: 'first', enabled: true },
    { name: 'user-agent', value: 'second', enabled: true }];
  const params = (entries: typeof headers) => ({
    request: { uid: 'tab', request: { url: 'grpc://test', headers: entries } },
    collection: { uid: 'collection' }, refresh: false
  });
  read.mockResolvedValue({ httpsAgentRequestFields: {} });
  await expect(refresh([params(headers)])).resolves.toMatchObject({ success: true });
  await expect(refresh([params([...headers].reverse())])).resolves.toMatchObject({ success: true });
  await expect(refresh([params(headers)])).resolves.toMatchObject({ success: true });
  expect(discover).toHaveBeenCalledTimes(2);
});

it('rejects an older discovery even after the newer cache entry is evicted', async () => {
  const refresh = handlers.get('grpc:load-methods-reflection')!;
  const params = (host: string) => ({ request: { uid: 'tab', request: { url: 'grpc://' + host } }, collection: { uid: 'collection' } });
  read.mockResolvedValue({ httpsAgentRequestFields: {} });
  let finish!: () => void;
  discover.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve({ version: 'old' }); }))
    .mockResolvedValueOnce({ version: 'new' });
  const pending = refresh([params('test')]);
  await vi.waitFor(() => expect(discover).toHaveBeenCalledOnce());
  try {
    await expect(refresh([params('test')])).resolves.toMatchObject({ success: true });
    for (let i = 0; i < 32; i++) {
      await expect(refresh([params('evict-' + i)]))
        .resolves.toMatchObject({ success: true });
    }
  } finally {
    finish();
  }
  await expect(pending).resolves.toMatchObject({ success: false, error: expect.stringContaining('superseded') });
});

it.each(['reflection', 'proto'])('generates samples from the current %s source, not another invocation or renderer metadata', async (mode) => {
  const start = handlers.get('grpc:start-connection')!;
  const sample = handlers.get('grpc:generate-sample-message')!;
  const params = (source: string, method: string) => ({
    request: { uid: 'tab', request: {
      url: mode === 'reflection' ? 'grpc://' + source : 'grpc://test',
      method, protoPath: mode === 'proto' ? source + '.proto' : undefined
    } },
    collection: { uid: 'collection', pathname: path.resolve('collection') }
  });
  read.mockResolvedValue({ httpsAgentRequestFields: {} });
  discover.mockResolvedValueOnce({ version: 'first' }).mockResolvedValueOnce({ version: 'second' });
  if (mode === 'proto') {
    discover.mockResolvedValueOnce({ version: 'first' }).mockResolvedValueOnce({ version: 'second' });
  }
  await expect(start([params('first', '/test')])).resolves.toEqual({ success: true });
  await expect(start([params('second', '/test')])).resolves.toEqual({ success: true });
  const generate = (source: string, method: string) => sample([{
    ...params(source, method), methodPath: method, options: { methodMetadata: { version: 'wrong' } }
  }]);
  await expect(generate('first', '/sibling')).resolves.toEqual({
    success: true, message: JSON.stringify({ version: 'first', sibling: true }, null, 2)
  });
  await expect(generate('second', '/test')).resolves.toEqual({
    success: true, message: JSON.stringify({ version: 'second' }, null, 2)
  });
  expect(discover).toHaveBeenCalledTimes(mode === 'proto' ? 4 : 2);
  discover.mockResolvedValueOnce({ version: 'cold' });
  await expect(generate('cold', '/test')).resolves.toEqual({
    success: true, message: JSON.stringify({ version: 'cold' }, null, 2)
  });
  expect(discover).toHaveBeenCalledTimes(mode === 'proto' ? 5 : 3);
});

it('retains explicit sample metadata without request context and rejects ambiguous fallback', async () => {
  const sample = handlers.get('grpc:generate-sample-message')!;
  await expect(sample([{ methodPath: '/test', options: { methodMetadata: { version: 'explicit' } } }]))
    .resolves.toEqual({ success: true, message: JSON.stringify({ version: 'explicit' }, null, 2) });
  await expect(sample([{ methodPath: '/test' }])).resolves.toMatchObject({ success: false });
  expect(discover).not.toHaveBeenCalled();
});

it('generates a local proto sample without transport credentials or reflection', async () => {
  const sample = handlers.get('grpc:generate-sample-message')!;
  read.mockRejectedValueOnce(new Error('unreadable client key'));
  const pathname = path.resolve('collection');
  try {
    await expect(sample([{
      request: { uid: 'tab', request: { url: 'grpc://test', method: '/test', protoPath: 'local.proto' } },
      collection: { uid: 'collection', pathname }, methodPath: '/test'
    }])).resolves.toMatchObject({ success: true });
    expect(read).not.toHaveBeenCalled();
    expect(discover).toHaveBeenCalledExactlyOnceWith('proto', path.join(pathname, 'local.proto'), []);
  } finally {
    read.mockReset();
  }
});

it.skipIf(process.platform === 'win32')('keeps a chained proto symlink local', async () => {
  const pathname = await mkdtemp(path.join(tmpdir(), 'grpc-proto-'));
  try {
    await writeFile(path.join(pathname, 'service.proto'), 'syntax = "proto3";');
    await symlink('service.proto', path.join(pathname, 'current.proto'));
    await symlink('current.proto', path.join(pathname, 'selected.proto'));
    const sample = handlers.get('grpc:generate-sample-message')!;
    await expect(sample([{
      request: { uid: 'tab', request: { url: 'grpc://test', method: '/test', protoPath: 'selected.proto' } },
      collection: { uid: 'collection', pathname }, methodPath: '/test'
    }])).resolves.toMatchObject({ success: true });
    expect(discover).toHaveBeenCalledExactlyOnceWith('proto', path.join(pathname, 'selected.proto'), []);
  } finally {
    await rm(pathname, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === 'win32')('reloads the selected proto when a symlink is retargeted', async () => {
  const pathname = await mkdtemp(path.join(tmpdir(), 'grpc-target-'));
  try {
    const selectedPath = path.join(pathname, 'selected.proto');
    const schema = (field: string) => 'syntax = "proto3"; package fixture; message Payload { string ' + field + ' = 1; } service Echo { rpc Call (Payload) returns (Payload); }';
    await writeFile(path.join(pathname, 'first.proto'), schema('first'));
    await writeFile(path.join(pathname, 'second.proto'), schema('second'));
    await symlink('first.proto', selectedPath);
    const actual = await vi.importActual<{ GrpcClient: new (emit: () => void) => {
      loadMethodsFromProtoFile: (file: string, dirs: string[]) => Promise<unknown>;
      methods: Map<string, { requestType: { type: { field: Array<{ name: string }> } } }>;
    } }>('@usebruno/requests');
    discover.mockImplementation(async (_mode, file, dirs) => {
      const client = new actual.GrpcClient(() => {});
      await client.loadMethodsFromProtoFile(file, dirs);

      return { fields: client.methods.get('/fixture.Echo/Call')!.requestType.type.field.map((field) => field.name) };
    });
    const sample = handlers.get('grpc:generate-sample-message')!;
    const params = { request: { uid: 'tab', request: { url: 'grpc://test', method: '/test', protoPath: 'selected.proto' } },
      collection: { uid: 'collection', pathname }, methodPath: '/test' };
    await expect(sample([params])).resolves.toEqual({ success: true, message: JSON.stringify({ fields: ['first'] }, null, 2) });
    await rm(selectedPath);
    await symlink('second.proto', selectedPath);
    await expect(sample([params])).resolves.toEqual({ success: true, message: JSON.stringify({ fields: ['second'] }, null, 2) });
    expect(discover).toHaveBeenCalledTimes(2);
  } finally {
    await rm(pathname, { recursive: true, force: true });
  }
});

it('reloads local picker methods even without an explicit refresh and after a failed load', async () => {
  const picker = handlers.get('grpc:load-methods-proto')!;
  const basePath = path.resolve('collection');
  const params = { filePath: 'service.proto', basePath, includeDirs: ['one', 'two'] };
  discover.mockResolvedValueOnce({ version: 'first' }).mockRejectedValueOnce(new Error('unreadable proto'))
    .mockResolvedValueOnce({ version: 'second' });
  await expect(picker([params])).resolves.toMatchObject({ success: true, methods: Array.from({ length: 3 }, () => ({ version: 'first' })) });
  await expect(picker([params])).resolves.toMatchObject({ success: false, error: 'unreadable proto' });
  await expect(picker([params])).resolves.toMatchObject({ success: true, methods: Array.from({ length: 3 }, () => ({ version: 'second' })) });
  expect(discover).toHaveBeenCalledTimes(3);
});

it('does not reuse a completed local load after overlapping refreshes settle', async () => {
  const picker = handlers.get('grpc:load-methods-proto')!;
  const params = { filePath: path.resolve('service.proto') };
  let finish!: () => void;
  discover.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ version: 'old' }); }))
    .mockResolvedValueOnce({ version: 'new' }).mockResolvedValueOnce({ version: 'next' });
  const pending = picker([params]);
  await vi.waitFor(() => expect(discover).toHaveBeenCalledTimes(1));
  try {
    const newer = await picker([params]);
    finish();
    await expect(pending).resolves.toEqual(newer);
    await expect(picker([params])).resolves.toMatchObject({
      success: true, methods: Array.from({ length: 3 }, () => ({ version: 'next' }))
    });
    expect(discover).toHaveBeenCalledTimes(3);
  } finally {
    finish();
  }
});

// Exercise the installed shared loader with the actual transitive import,
// rather than deriving the schema version from the root path or a mock identity.
const checkTransitiveProtoReload = async (change: 'edit' | 'retarget') => {
  const pathname = await mkdtemp(path.join(tmpdir(), 'grpc-import-'));
  try {
    const root = path.join(pathname, 'service.proto');
    const imported = path.join(pathname, 'types.proto');
    const first = path.join(pathname, 'first.proto');
    const second = path.join(pathname, 'second.proto');
    const message = (field: string) => 'syntax = "proto3"; package fixture; message Payload { string ' + field + ' = 1; }';
    await writeFile(root, 'syntax = "proto3"; package fixture; import "types.proto"; service Echo { rpc Call (Payload) returns (Payload); }');
    if (change === 'retarget') {
      await writeFile(first, message('first'));
      await writeFile(second, message('second'));
      await symlink('first.proto', imported);
    } else {
      await writeFile(imported, message('first'));
    }

    const actual = await vi.importActual<{ GrpcClient: new (emit: () => void) => {
      loadMethodsFromProtoFile: (file: string, dirs: string[]) => Promise<unknown>;
      methods: Map<string, { requestType: { type: { field: Array<{ name: string }> } } }>;
    } }>('@usebruno/requests');
    discover.mockImplementation(async (_mode, file, dirs) => {
      const client = new actual.GrpcClient(() => {});
      await client.loadMethodsFromProtoFile(file, dirs);

      return { fields: client.methods.get('/fixture.Echo/Call')!.requestType.type.field.map(field => field.name) };
    });
    const picker = handlers.get('grpc:load-methods-proto')!;
    const sample = handlers.get('grpc:generate-sample-message')!;
    const params = { filePath: root, includeDirs: [pathname] };
    const sampleParams = { request: { uid: 'tab', request: { url: 'grpc://test', method: '/test', protoPath: root } },
      collection: { uid: 'collection', pathname, brunoConfig: { protobuf: { importPaths: [{ path: pathname, enabled: true }] } } },
      methodPath: '/test' };
    await expect(picker([params])).resolves.toMatchObject({ success: true, methods: Array.from({ length: 3 }, () => ({ fields: ['first'] })) });
    if (change === 'retarget') {
      await rm(imported);
      await symlink('second.proto', imported);
    } else {
      await writeFile(imported, message('second'));
    }
    await expect(sample([sampleParams])).resolves.toEqual({ success: true, message: JSON.stringify({ fields: ['second'] }, null, 2) });
    await expect(picker([params])).resolves.toMatchObject({ success: true, methods: Array.from({ length: 3 }, () => ({ fields: ['second'] })) });
    expect(discover).toHaveBeenCalledTimes(3);
  } finally {
    await rm(pathname, { recursive: true, force: true });
  }
};

it('reloads transitive proto imports after a content edit', () => checkTransitiveProtoReload('edit'));
it.skipIf(process.platform === 'win32')('reloads transitive proto imports after a symlink retarget', () => checkTransitiveProtoReload('retarget'));

it.each([
  [false, false, 'unary'],
  [true, false, 'client-streaming'],
  [false, true, 'server-streaming'],
  [true, true, 'bidi-streaming']
])('uses the resolved codec flags for invocation and request event (%s, %s)', async (requestStream, responseStream, methodType) => {
  const start = handlers.get('grpc:start-connection')!;
  read.mockResolvedValue({ httpsAgentRequestFields: {} });
  discover.mockResolvedValueOnce({ requestStream, responseStream });
  await expect(start([{
    request: { uid: 'tab', request: { url: 'grpc://test', method: '/test', methodType: 'stale', protoPath: 'test.proto' } },
    collection: { uid: 'collection', pathname: '/collection' }
  }])).resolves.toEqual({ success: true });
  expect(connect).toHaveBeenCalledWith(expect.objectContaining({
    request: expect.objectContaining({ methodType })
  }));
  expect(sendEvent).toHaveBeenCalledWith('grpc:request', 'tab', 'collection', expect.objectContaining({ methodType }));
});
