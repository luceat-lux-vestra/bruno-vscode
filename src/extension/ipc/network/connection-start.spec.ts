import { beforeEach, expect, it, vi } from 'vitest';
import { registerWsEventHandlers } from './ws-event-handlers';
import { registerGrpcEventHandlers } from './grpc-event-handlers';

const { handlers, read, connect, queue } = vi.hoisted(() => ({
  handlers: new Map<string, (args: unknown[]) => Promise<unknown>>(),
  read: vi.fn(), connect: vi.fn(), queue: vi.fn()
}));

vi.mock('../handlers', () => ({ registerHandler: handlers.set.bind(handlers), sendToWebview: vi.fn() }));
vi.mock('../../store/runtime-variables', () => ({ getRuntimeVariables: () => ({}) }));
vi.mock('../../store/preferences', () => ({ getPreferences: () => ({}) }));
vi.mock('../../utils/collection', () => ({ getEnvVars: () => ({}), getTreePathFromCollectionToItem: () => [] }));
vi.mock('./prepare-request', () => ({ setAuthHeaders: (item: unknown) => item, applyWsseHeader: vi.fn() }));
vi.mock('./interpolate-vars', () => ({ interpolateVars: vi.fn() }));
vi.mock('./cert-utils', () => ({ getCertsAndProxyConfig: read }));
vi.mock('@usebruno/requests', () => ({
  WsClient: class { startConnection = connect; queueMessage = queue; close = vi.fn(); },
  GrpcClient: class { startConnection = connect; cancel = vi.fn(); }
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
  const request = { uid: 'tab', request: { url: protocol + '://test', body: { ws: [{ content: 'hello' }] } } };
  const params = { request, collection: { uid: 'collection' }, settings: {} };
  const certs = { httpsAgentRequestFields: {} };
  let complete!: () => void;
  read.mockImplementationOnce(() => new Promise((resolve) => { complete = () => resolve(certs); }))
    .mockResolvedValueOnce(certs);
  const pending = start([params]);
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
  await close(ws ? ['tab'] : [{ requestId: 'tab' }]);
  const next = start([params]);
  await expect(pending).resolves.toEqual({ success: false });
  expect(read.mock.calls[0][0].signal.aborted).toBe(true);
  complete();
  await expect(next).resolves.toEqual({ success: true });
  expect(connect).toHaveBeenCalledOnce();
  expect(queue).toHaveBeenCalledTimes(ws ? 1 : 0);
});
