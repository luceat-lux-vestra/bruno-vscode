import { beforeEach, expect, it, vi } from 'vitest';
import { registerWsEventHandlers } from './ws-event-handlers';
import { registerGrpcEventHandlers } from './grpc-event-handlers';

const { handlers, read, connect, queue, status, discover } = vi.hoisted(() => ({
  handlers: new Map<string, (args: unknown[]) => Promise<unknown>>(),
  discover: vi.fn(), read: vi.fn(), connect: vi.fn(), queue: vi.fn(), status: vi.fn()
}));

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
    methods = new Map([['/cached', {}]]);
    startConnection = connect;
    cancel = vi.fn();
    async loadMethodsFromReflection() {
      const definition = await discover('reflection');
      this.methods.set('/test', definition);
      this.methods.set('/sibling', definition);
      this.methods.set('/cached', definition);
    }
    async loadMethodsFromProtoFile() {
      const definition = await discover('proto');
      this.methods.set('/test', definition);
      this.methods.set('/sibling', definition);
      this.methods.set('/cached', definition);
    }
  }
}));

beforeEach(() => {
  vi.clearAllMocks();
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
  await vi.waitFor(() => expect(discover).toHaveBeenCalledWith(mode));
  try {
    await expect(start([params])).resolves.toEqual({ success: true });
  } finally {
    finish();
  }
  await expect(old).resolves.toEqual({ success: false });
  expect(connect).toHaveBeenCalledOnce();
  expect(connect.mock.instances[0]).toMatchObject({
    methods: new Map([['/cached', {}], ['/test', { version: 'new' }], ['/sibling', { version: 'new' }]])
  });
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

it.each(['reflection', 'proto'])('reuses sibling methods after %s discovery without replacing existing definitions', async (mode) => {
  const start = handlers.get('grpc:start-connection')!;
  const params = (method: string) => ({
    request: { uid: 'tab', request: {
      url: 'grpc://test', method, protoPath: mode === 'proto' ? 'test.proto' : undefined
    } },
    collection: { uid: 'collection', pathname: '/collection' }
  });
  read.mockResolvedValue({ httpsAgentRequestFields: {} });
  discover.mockResolvedValueOnce({ version: 'discovered' });
  await expect(start([params('/test')])).resolves.toEqual({ success: true });
  await expect(start([params('/sibling')])).resolves.toEqual({ success: true });
  expect(discover).toHaveBeenCalledExactlyOnceWith(mode);
  expect(connect).toHaveBeenCalledTimes(2);
  expect(connect.mock.instances[1]).toMatchObject({
    methods: new Map([['/cached', {}], ['/test', { version: 'discovered' }], ['/sibling', { version: 'discovered' }]])
  });
});
