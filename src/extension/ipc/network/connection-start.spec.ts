import { beforeEach, expect, it, vi } from 'vitest';
import path from 'path';
import { mkdtemp, writeFile, symlink, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { registerWsEventHandlers } from './ws-event-handlers';
import { registerGrpcEventHandlers } from './grpc-event-handlers';

const { handlers, read, connect, queue, status, discover, selected } = vi.hoisted(() => ({
  handlers: new Map<string, (args: unknown[]) => Promise<unknown>>(),
  discover: vi.fn(), read: vi.fn(), connect: vi.fn(), queue: vi.fn(), status: vi.fn(), selected: vi.fn()
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, realpath: vi.fn(actual.realpath) };
});

vi.mock('../handlers', () => ({ registerHandler: handlers.set.bind(handlers), sendToWebview: vi.fn() }));
vi.mock('../../store/runtime-variables', () => ({ getRuntimeVariables: () => ({}) }));
vi.mock('../../store/preferences', () => ({ getPreferences: () => ({}) }));
vi.mock('../../utils/collection', () => ({ getEnvVars: () => ({}), getTreePathFromCollectionToItem: () => [] }));
vi.mock('./prepare-request', () => ({ setAuthHeaders: (item: unknown) => item, applyWsseHeader: vi.fn() }));
vi.mock('./interpolate-vars', () => ({ interpolateVars: vi.fn() }));
vi.mock('./cert-utils', () => ({ getCertsAndProxyConfig: read }));
vi.mock('@usebruno/requests', () => ({
  WsClient: class {
    startConnection = connect;
    queueMessage = queue;
    connectionStatus = status;
    close = vi.fn();
  },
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
      this.methods.set('/sibling', definition);
      this.methods.set('/cached', definition);
      return [...this.methods.values()];
    }
    async loadMethodsFromProtoFile(filePath: string, includeDirs: string[]) {
      const definition = await discover('proto', filePath, includeDirs);
      this.methods.set('/test', definition);
      this.methods.set('/sibling', definition);
      this.methods.set('/cached', definition);
      return [...this.methods.values()];
    }
  }
}));

beforeEach(() => {
  vi.clearAllMocks();
  discover.mockReset().mockResolvedValue({ version: 'default' });
  registerWsEventHandlers();
  registerGrpcEventHandlers();
});

it.each(['ws', 'grpc'])('invalidates only the pending %s start when closed during certificate I/O', async (protocol) => {
  const ws = protocol === 'ws';
  const start = handlers.get(ws ? 'renderer:ws:start-connection' : 'grpc:start-connection')!;
  const close = handlers.get(ws ? 'renderer:ws:close-connection' : 'grpc:cancel-request')!;
  const request = { uid: 'tab', request: { url: protocol + '://test', method: '/cached', body: { ws: [{ content: 'hello' }] } } };
  const params = { request, collection: { uid: 'collection' }, settings: {} };
  const certs = { httpsAgentRequestFields: {} };
  let complete!: () => void;
  read.mockImplementationOnce(() => new Promise((resolve) => { complete = () => resolve(certs); }))
    .mockResolvedValueOnce(certs);
  const pending = start([params]);
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
  await close(ws ? ['tab'] : [{ requestId: 'tab' }]);
  await vi.waitFor(() => expect(read.mock.calls[0][0].signal.aborted).toBe(true));
  await expect(pending).resolves.toEqual({ success: false });
  expect(connect).not.toHaveBeenCalled();
  expect(queue).not.toHaveBeenCalled();
  const next = start([params]);
  complete();
  await expect(next).resolves.toEqual({ success: true });
  expect(connect).toHaveBeenCalledOnce();
  expect(queue).toHaveBeenCalledTimes(ws ? 1 : 0);
});

it.each([0, 100, undefined])('includes certificate I/O in the WebSocket handshake timeout (%s)', async (timeout) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const request = { uid: 'ws-tab', request: { url: 'ws://test', body: { ws: [{ content: 'hello' }] } } };
    const params = { request, collection: { uid: 'collection' }, settings: { timeout } };
    let finish!: () => void;
    read.mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({ httpsAgentRequestFields: {} });
    }));
    const start = handlers.get('renderer:ws:start-connection')!;
    const result = start([params]).catch((error) => error);
    await vi.advanceTimersByTimeAsync(timeout === undefined ? 30_000 : timeout === 0 ? 31_000 : 40);
    expect(read).toHaveBeenCalledOnce();
    if (timeout === undefined) {
      expect(read.mock.calls[0][0].signal.aborted).toBe(true);
      await expect(result).resolves.toMatchObject({ code: 'ECONNABORTED' });
      expect(queue).not.toHaveBeenCalled();
      expect(connect).not.toHaveBeenCalled();
    } else {
      finish();
      await expect(result).resolves.toEqual({ success: true });
      expect(connect.mock.calls[0][0].options.timeout).toBe(timeout === 0 ? 0 : 60);
    }
  } finally {
    log.mockRestore();
    vi.useRealTimers();
  }
});

it.each(['connected', 'connecting', 'disconnecting', 'disconnected'])('queues messages only for a live WebSocket (%s)', async (state) => {
  const item = { uid: 'tab', request: { url: 'ws://test', body: { ws: [{ content: 'hello' }] } } };
  const send = handlers.get('renderer:ws:queue-message')!;
  status.mockReturnValueOnce(state);
  const live = state === 'connected' || state === 'connecting';
  await expect(send([{ item, collection: { uid: 'collection' } }])).resolves.toEqual({ success: live });
  expect(queue).toHaveBeenCalledTimes(live ? 1 : 0);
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

it.each(['reflection', 'proto'])('reuses siblings only from the same %s source', async (mode) => {
  const start = handlers.get('grpc:start-connection')!;
  const params = (method: string, source: string) => ({
    request: { uid: 'tab', request: {
      url: mode === 'reflection' ? 'grpc://' + source : 'grpc://test',
      method, protoPath: mode === 'proto' ? source + '.proto' : undefined
    } },
    collection: { uid: 'collection', pathname: '/collection' }
  });
  read.mockResolvedValue({ httpsAgentRequestFields: {} });
  discover.mockResolvedValueOnce({ version: 'first' }).mockResolvedValueOnce({ version: 'second' });
  for (const [method, source] of [
    ['/test', 'first'], ['/sibling', 'first'], ['/sibling', 'second'], ['/test', 'second'], ['/test', 'first']
  ]) {
    await expect(start([params(method, source)])).resolves.toEqual({ success: true });
  }
  expect(discover).toHaveBeenCalledTimes(2);
  expect(selected.mock.calls.map(([definition]) => definition.version))
    .toEqual(['first', 'first', 'second', 'second', 'first']);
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

it('isolates ordered proto import directories and restores them after eviction', async () => {
  const start = handlers.get('grpc:start-connection')!;
  const refresh = handlers.get('grpc:load-methods-proto')!;
  const pathname = path.resolve('collection');
  const filePath = path.join(pathname, 'test.proto');
  const config = (dirs: string[]) => ({
    request: { uid: 'tab', request: { url: 'grpc://test', method: '/test', protoPath: 'test.proto' } },
    collection: { uid: 'collection', pathname, brunoConfig: { protobuf: {
      importPaths: [...dirs.map((dir) => ({ path: dir, enabled: true })), { path: 'disabled', enabled: false }]
    } } }
  });
  const first = ['one', 'two'].map((dir) => path.join(pathname, dir));
  const second = [...first].reverse();
  read.mockResolvedValue({ httpsAgentRequestFields: {} });
  discover.mockResolvedValueOnce({ version: 'first' }).mockResolvedValueOnce({ version: 'second' });
  await expect(refresh([{ filePath, includeDirs: first }])).resolves.toMatchObject({ success: true });
  await expect(start([config(['one', 'two'])])).resolves.toEqual({ success: true });
  await expect(start([config(['two', 'one'])])).resolves.toEqual({ success: true });
  expect(selected.mock.calls.map(([definition]) => definition.version)).toEqual(['first', 'second']);
  expect(discover.mock.calls).toEqual([['proto', filePath, first], ['proto', filePath, second]]);
  for (let i = 0; i < 32; i++) {
    await expect(refresh([{ filePath: path.join(pathname, 'other-' + i + '.proto') }]))
      .resolves.toMatchObject({ success: true });
  }
  await expect(start([config(['one', 'two'])])).resolves.toEqual({ success: true });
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

it('rejects an older discovery even after the newer cache entry is evicted', async () => {
  const refresh = handlers.get('grpc:load-methods-proto')!;
  const filePath = path.resolve('test.proto');
  let finish!: () => void;
  discover.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve({ version: 'old' }); }))
    .mockResolvedValueOnce({ version: 'new' });
  const pending = refresh([{ filePath }]);
  await vi.waitFor(() => expect(discover).toHaveBeenCalledOnce());
  try {
    await expect(refresh([{ filePath }])).resolves.toMatchObject({ success: true });
    for (let i = 0; i < 32; i++) {
      await expect(refresh([{ filePath: path.resolve('evict-' + i + '.proto') }]))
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
  await expect(start([params('first', '/test')])).resolves.toEqual({ success: true });
  await expect(start([params('second', '/test')])).resolves.toEqual({ success: true });
  const generate = (source: string, method: string) => sample([{
    ...params(source, method), methodPath: method, options: { methodMetadata: { version: 'wrong' } }
  }]);
  await expect(generate('first', '/sibling')).resolves.toEqual({
    success: true, message: JSON.stringify({ version: 'first' }, null, 2)
  });
  await expect(generate('second', '/test')).resolves.toEqual({
    success: true, message: JSON.stringify({ version: 'second' }, null, 2)
  });
  expect(discover).toHaveBeenCalledTimes(2);
  discover.mockResolvedValueOnce({ version: 'cold' });
  await expect(generate('cold', '/test')).resolves.toEqual({
    success: true, message: JSON.stringify({ version: 'cold' }, null, 2)
  });
  expect(discover).toHaveBeenCalledTimes(3);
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
    await writeFile(path.join(pathname, 'first.proto'), 'syntax = "proto3";');
    await writeFile(path.join(pathname, 'second.proto'), 'syntax = "proto3";');
    await symlink('first.proto', selectedPath);
    const sample = handlers.get('grpc:generate-sample-message')!;
    const params = { request: { uid: 'tab', request: { url: 'grpc://test', method: '/test', protoPath: 'selected.proto' } },
      collection: { uid: 'collection', pathname }, methodPath: '/test' };
    discover.mockResolvedValueOnce({ version: 'first' }).mockResolvedValueOnce({ version: 'second' });
    await expect(sample([params])).resolves.toEqual({ success: true, message: JSON.stringify({ version: 'first' }, null, 2) });
    await rm(selectedPath);
    await symlink('second.proto', selectedPath);
    await expect(sample([params])).resolves.toEqual({ success: true, message: JSON.stringify({ version: 'second' }, null, 2) });
    expect(discover).toHaveBeenCalledTimes(2);
  } finally {
    await rm(pathname, { recursive: true, force: true });
  }
});

it('uses the host proto picker cache only for the same ordered imports', async () => {
  const refresh = handlers.get('grpc:load-methods-proto')!;
  const basePath = path.resolve('collection');
  const params = { filePath: 'service.proto', basePath, includeDirs: ['one', 'two'], refresh: false };
  discover.mockResolvedValueOnce({ version: 'first' }).mockResolvedValueOnce({ version: 'second' }).mockResolvedValueOnce({ version: 'refresh' });
  const first = await refresh([params]);
  await expect(refresh([params])).resolves.toEqual(first);
  await expect(refresh([{ ...params, includeDirs: ['two', 'one'] }])).resolves.toMatchObject({ success: true, methods: [{ version: 'second' }, { version: 'second' }, { version: 'second' }] });
  await expect(refresh([{ ...params, refresh: true }])).resolves.toMatchObject({ success: true, methods: [{ version: 'refresh' }, { version: 'refresh' }, { version: 'refresh' }] });
  expect(discover).toHaveBeenCalledTimes(3);
});

it('bypasses proto discovery cache when an unused include path identity is inaccessible', async () => {
  const pathname = await mkdtemp(path.join(tmpdir(), 'grpc-identity-'));
  try {
    const proto = path.join(pathname, 'service.proto');
    const include = path.join(pathname, 'inaccessible');
    await writeFile(proto, 'syntax = "proto3";');
    const denied = Object.assign(new Error('Permission denied'), { code: 'EACCES' });
    const picker = handlers.get('grpc:load-methods-proto')!;
    const params = { filePath: proto, includeDirs: [include], refresh: false };
    discover.mockResolvedValueOnce({ version: 'first' }).mockResolvedValueOnce({ version: 'second' });
    for (const version of ['first', 'second']) {
      vi.mocked(realpath).mockResolvedValueOnce(proto).mockRejectedValueOnce(denied);
      await expect(picker([params])).resolves.toMatchObject({
        success: true, methods: [{ version }, { version }, { version }]
      });
    }
    expect(discover).toHaveBeenCalledTimes(2);
    expect(discover).toHaveBeenNthCalledWith(1, 'proto', proto, [include]);
    expect(discover).toHaveBeenNthCalledWith(2, 'proto', proto, [include]);
  } finally {
    await rm(pathname, { recursive: true, force: true });
  }
});

it('invalidates the prior proto codec after an uncertain refresh without evicting unrelated sources', async () => {
  const pathname = await mkdtemp(path.join(tmpdir(), 'grpc-refresh-identity-'));
  try {
    const proto = path.join(pathname, 'service.proto');
    const other = path.join(pathname, 'other.proto');
    const include = path.join(pathname, 'include');
    await writeFile(proto, 'syntax = "proto3";');
    await writeFile(other, 'syntax = "proto3";');
    const picker = handlers.get('grpc:load-methods-proto')!;
    const params = { filePath: proto, includeDirs: [include], refresh: false };
    const otherParams = { ...params, filePath: other };
    discover.mockResolvedValueOnce({ version: 'old' }).mockResolvedValueOnce({ version: 'unrelated' })
      .mockResolvedValueOnce({ version: 'new' }).mockResolvedValueOnce({ version: 'new' });
    const old = await picker([params]);
    const unrelated = await picker([otherParams]);
    vi.mocked(realpath).mockResolvedValueOnce(await realpath(proto)).mockRejectedValueOnce(
      Object.assign(new Error('Permission denied'), { code: 'EACCES' })
    );
    const refreshed = await picker([{ ...params, refresh: true }]);
    expect(refreshed).not.toEqual(old);
    const sample = handlers.get('grpc:generate-sample-message')!;
    await expect(sample([{
      request: { uid: 'tab', request: { url: 'grpc://test', method: '/test', protoPath: proto } },
      collection: { uid: 'collection', pathname, brunoConfig: { protobuf: { importPaths: [{ path: include, enabled: true }] } } },
      methodPath: '/test'
    }])).resolves.toEqual({ success: true, message: JSON.stringify({ version: 'new' }, null, 2) });
    await expect(picker([otherParams])).resolves.toEqual(unrelated);
    await expect(picker([params])).resolves.toEqual(refreshed);
    expect(discover).toHaveBeenCalledTimes(4);
  } finally {
    await rm(pathname, { recursive: true, force: true });
  }
});

it('fences a pending identified proto discovery after an uncertain refresh', async () => {
  const pathname = await mkdtemp(path.join(tmpdir(), 'grpc-fence-identity-'));
  let finish: (() => void) | undefined;
  try {
    const proto = path.join(pathname, 'service.proto');
    const include = path.join(pathname, 'include');
    await writeFile(proto, 'syntax = "proto3";');
    const picker = handlers.get('grpc:load-methods-proto')!;
    const params = { filePath: proto, includeDirs: [include], refresh: true };
    discover.mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({ version: 'old' });
    })).mockResolvedValueOnce({ version: 'new' }).mockResolvedValueOnce({ version: 'new' });
    const pending = picker([params]);
    await vi.waitFor(() => expect(discover).toHaveBeenCalledTimes(1));
    vi.mocked(realpath).mockResolvedValueOnce(await realpath(proto)).mockRejectedValueOnce(
      Object.assign(new Error('Permission denied'), { code: 'EACCES' })
    );
    const refreshed = await picker([params]);
    finish!();
    await expect(pending).resolves.toMatchObject({ success: false, error: expect.stringContaining('superseded') });
    await expect(picker([{ ...params, refresh: false }])).resolves.toEqual(refreshed);
    expect(discover).toHaveBeenCalledTimes(3);
  } finally {
    finish?.();
    await rm(pathname, { recursive: true, force: true });
  }
});

it.each([true, false])('preserves newer identified discovery when an older uncertain refresh finishes (pending=%s)', async (pendingAtCompletion) => {
  const pathname = await mkdtemp(path.join(tmpdir(), 'grpc-uncertain-order-'));
  let finishOld: (() => void) | undefined;
  let finishNew: (() => void) | undefined;
  try {
    const proto = path.join(pathname, 'service.proto');
    const include = path.join(pathname, 'include');
    await writeFile(proto, 'syntax = "proto3";');
    const picker = handlers.get('grpc:load-methods-proto')!;
    const params = { filePath: proto, includeDirs: [include], refresh: true };
    vi.mocked(realpath).mockResolvedValueOnce(await realpath(proto)).mockRejectedValueOnce(
      Object.assign(new Error('Permission denied'), { code: 'EACCES' })
    );
    discover.mockImplementationOnce(() => new Promise((resolve) => {
      finishOld = () => resolve({ version: 'old' });
    })).mockImplementationOnce(() => new Promise((resolve) => {
      finishNew = () => resolve({ version: 'new' });
    }));
    const older = picker([params]);
    await vi.waitFor(() => expect(discover).toHaveBeenCalledTimes(1));
    const newer = picker([params]);
    await vi.waitFor(() => expect(discover).toHaveBeenCalledTimes(2));
    const expected = { success: true, methods: Array.from({ length: 3 }, () => ({ version: 'new' })) };
    if (!pendingAtCompletion) {
      finishNew!();
      await expect(newer).resolves.toEqual(expected);
    }
    finishOld!();
    await expect(older).resolves.toMatchObject({ success: true });
    if (pendingAtCompletion) {
      finishNew!();
      await expect(newer).resolves.toEqual(expected);
    }
    await expect(picker([{ ...params, refresh: false }])).resolves.toEqual(expected);
    expect(discover).toHaveBeenCalledTimes(2);
  } finally {
    finishOld?.();
    finishNew?.();
    await rm(pathname, { recursive: true, force: true });
  }
});
