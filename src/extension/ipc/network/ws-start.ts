import { remainingRequestTime, waitForProxyResolution, type RequestDeadline } from './request-lifecycle';

interface ClosingWebSocketClient {
  connectionStatus(requestId: string): string;
  close(requestId: string): Promise<void>;
}

/**
 * The shared client reuses open sockets but awaits an in-flight close before
 * creating a new one. Join that close before dispatch, so cancellation and the
 * startup deadline remain under our control without touching a newer socket.
 */
export const startAfterWebSocketClose = async <T>(
  client: ClosingWebSocketClient, requestId: string, signal: AbortSignal,
  deadline: RequestDeadline | undefined, configuredTimeout: number | undefined,
  dispatch: (timeout: number | undefined) => Promise<T>
): Promise<T> => {
  signal.throwIfAborted();
  if (deadline) {
    remainingRequestTime(deadline);
  }
  if (client.connectionStatus(requestId) === 'disconnecting') {
    // Capture the existing close promise synchronously. Calling close in a
    // deferred callback could accidentally close a replacement connection.
    const closing = client.close(requestId);
    await waitForProxyResolution(() => closing, signal, deadline);
  }
  signal.throwIfAborted();
  const timeout = deadline ? Math.ceil(remainingRequestTime(deadline)) : configuredTimeout;
  // A settled close that still reports disconnecting is not permission to
  // start a socket or repeatedly close a possibly newer connection.
  if (client.connectionStatus(requestId) === 'disconnecting') {
    throw Object.assign(new Error('WebSocket is still disconnecting; retry the request'), { code: 'EBUSY' });
  }
  // No await between the status check and dispatch: the pinned client's
  // socket creation is synchronous when there is no pending close.
  return dispatch(timeout);
};
