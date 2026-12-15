import { describe, test, expect, vi } from 'vitest';

vi.mock('vscode', () => ({}));

const { default: collectionsReducer, runRequestEvent, initRunRequestEvent, runFolderEvent, requestCancelled, responseReceived,
  testResultsReceived, assertionResultsReceived, preRequestTestResultsReceived, postResponseTestResultsReceived, updateRequestProtoPath } = await import('./index');

const ERROR_CONTEXT = {
  errorType: 'Error',
  filePath: 'Ping.bru',
  errorLine: 2,
  lines: [{ lineNumber: 2, content: 'bru.setEnvVar("Bad Name", "x");', isError: true }],
  stack: '    at Ping.bru:13:5'
};

const makeState = (item: any = { uid: 'req-1', name: 'Ping', type: 'http-request', request: { url: '' } }): any => ({
  collections: [{
    uid: 'col-1',
    name: 'Test',
    pathname: '/test',
    items: [item],
    environments: [],
    brunoConfig: {},
    root: { request: { vars: { req: [], res: [] } } }
  }],
  collectionSortOrder: 'default',
  activeConnections: []
});

const itemOf = (state: any) => state.collections[0].items[0];

test('accepts an identified HTTP response only for the initialized execution', () => {
  const key = { collectionUid: 'col-1', itemUid: 'req-1' };
  const response = { status: 200 };
  const uninitialized = makeState();
  expect(collectionsReducer(uninitialized, responseReceived({ ...key, requestUid: 'old', response }))).toBe(uninitialized);
  const initialized = collectionsReducer(uninitialized, initRunRequestEvent({ ...key, requestUid: 'current' }));
  expect(collectionsReducer(initialized, responseReceived({ ...key, requestUid: 'old', response }))).toBe(initialized);
  const done = collectionsReducer(initialized, responseReceived({ ...key, requestUid: 'current', response }));
  expect(itemOf(done)).toMatchObject({ response, requestState: 'received', loading: false });
});

test('stores the queued cancellation token and ignores completion from a superseded request', () => {
  const key = { collectionUid: 'col-1', itemUid: 'req-1' };
  let state = collectionsReducer(makeState(), initRunRequestEvent({ ...key, requestUid: 'first' }));
  state = collectionsReducer(state, runRequestEvent({ ...key, requestUid: 'first', type: 'request-queued', cancelTokenUid: 'token-first' }));
  expect(itemOf(state)).toMatchObject({ requestState: 'sending', cancelTokenUid: 'token-first' });
  state = collectionsReducer(state, initRunRequestEvent({ ...key, requestUid: 'second' }));
  state = collectionsReducer(state, runRequestEvent({ ...key, requestUid: 'second', type: 'request-queued', cancelTokenUid: 'token-second' }));
  expect(collectionsReducer(state, runRequestEvent({ ...key, requestUid: 'first', type: 'request-sent', cancelTokenUid: 'token-first' }))).toBe(state);
  expect(collectionsReducer(state, requestCancelled({ ...key, cancelTokenUid: 'token-first' }))).toBe(state);
  expect(collectionsReducer(state, responseReceived({ ...key, requestUid: 'first', response: null }))).toBe(state);
  const done = collectionsReducer(state, requestCancelled({ ...key, cancelTokenUid: 'token-second' }));
  expect(itemOf(done)).toMatchObject({ requestState: 'cancelled', cancelTokenUid: null });
});

describe('script execution events record the failing phase', () => {
  test.each([
    ['pre-request-script-execution', 'preRequest'],
    ['post-response-script-execution', 'postResponse'],
    ['test-script-execution', 'test']
  ])('%s stores the message and context', (type, field) => {
    const result = collectionsReducer(makeState(), runRequestEvent({
      collectionUid: 'col-1',
      itemUid: 'req-1',
      type,
      errorMessage: 'Variable name: "Bad Name" contains invalid characters!',
      errorContext: ERROR_CONTEXT
    } as any));

    const item = itemOf(result);
    expect(item[`${field}ScriptErrorMessage`]).toContain('invalid characters');
    expect(item[`${field}ScriptErrorContext`]).toEqual(ERROR_CONTEXT);
  });

  test('a successful phase clears its previous error', () => {
    const state = makeState({
      uid: 'req-1',
      name: 'Ping',
      type: 'http-request',
      request: { url: '' },
      postResponseScriptErrorMessage: 'boom',
      postResponseScriptErrorContext: ERROR_CONTEXT
    });

    const result = collectionsReducer(state, runRequestEvent({
      collectionUid: 'col-1',
      itemUid: 'req-1',
      type: 'post-response-script-execution',
      errorMessage: null,
      errorContext: null
    } as any));

    expect(itemOf(result).postResponseScriptErrorMessage).toBeNull();
    expect(itemOf(result).postResponseScriptErrorContext).toBeNull();
  });

  test('reporting an error does not put the request back into the sending state', () => {
    const state = makeState({ uid: 'req-1', name: 'Ping', type: 'http-request', request: { url: '' }, requestState: null, testResults: [{ status: 'pass' }] });

    const result = collectionsReducer(state, runRequestEvent({
      collectionUid: 'col-1',
      itemUid: 'req-1',
      type: 'post-response-script-execution',
      errorMessage: 'boom',
      errorContext: ERROR_CONTEXT
    } as any));

    expect(itemOf(result).requestState).toBeNull();
    expect(itemOf(result).testResults).toEqual([{ status: 'pass' }]);
  });

  test('a new run starts with the previous run\'s script errors cleared', () => {
    const state = makeState({
      uid: 'req-1',
      name: 'Ping',
      type: 'http-request',
      request: { url: '' },
      preRequestScriptErrorMessage: 'boom',
      preRequestScriptErrorContext: ERROR_CONTEXT,
      testScriptErrorMessage: 'boom'
    });

    const result = collectionsReducer(state, initRunRequestEvent({
      collectionUid: 'col-1',
      itemUid: 'req-1',
      requestUid: 'run-2'
    } as any));

    const item = itemOf(result);
    expect(item.preRequestScriptErrorMessage).toBeNull();
    expect(item.preRequestScriptErrorContext).toBeNull();
    expect(item.testScriptErrorMessage).toBeNull();
    expect(item.requestState).toBe('queued');
  });
  test('a new run clears the previous run\'s test results', () => {
    const state = makeState({
      uid: 'req-1',
      name: 'Ping',
      type: 'http-request',
      request: { url: '' },
      preRequestTestResults: [{ uid: 'stale', description: 'old', passed: true }],
      testResults: [{ uid: 'stale', description: 'old', passed: true }]
    });

    const item = itemOf(collectionsReducer(state, initRunRequestEvent({
      collectionUid: 'col-1',
      itemUid: 'req-1',
      requestUid: 'run-2'
    } as any)));

    expect(item.preRequestTestResults).toEqual([]);
    expect(item.testResults).toEqual([]);
  });

  test('request-sent keeps test results a pre-request script already reported', () => {
    // The pre-request script reports its results before 'request-sent' arrives, so that event must
    // not clear the buckets or the Tests tab loses them.
    const state = makeState({
      uid: 'req-1',
      name: 'Ping',
      type: 'http-request',
      request: { url: '' },
      preRequestTestResults: [{ uid: 't1', description: 'ran before the throw', passed: true }]
    });

    const item = itemOf(collectionsReducer(state, runRequestEvent({
      collectionUid: 'col-1',
      itemUid: 'req-1',
      requestUid: 'run-1',
      type: 'request-sent',
      requestSent: { url: 'http://localhost' }
    } as any)));

    expect(item.preRequestTestResults).toEqual([
      { uid: 't1', description: 'ran before the throw', passed: true }
    ]);
    expect(item.requestSent).toEqual({ url: 'http://localhost' });
  });
  test('a runner pre-request failure is marked script-sourced, not a request failure', () => {
    // The runner reports a failed pre-request script on the same channel as a request failure, so
    // the marker is what lets the response pane still show the card for it.
    const state = {
      collections: [{
        uid: 'col-1',
        runnerResult: { items: [{ uid: 'req-1', status: 'running' }] },
        items: [{ uid: 'req-1', name: 'Ping', type: 'http-request', request: { url: '' } }]
      }]
    } as any;

    const result = collectionsReducer(state, runFolderEvent({
      collectionUid: 'col-1',
      type: 'error',
      error: 'Pre-request script error: boom',
      errorSource: 'script',
      responseReceived: {},
      itemUid: 'req-1'
    } as any));

    const item = result.collections[0].runnerResult.items[0] as any;
    expect(item.errorSource).toBe('script');
    expect(item.status).toBe('error');
  });
});

describe('runner cancellation', () => {
  test.each(['queued', 'running'])('finishes a %s item without changing earlier results', (status) => {
    const state = makeState();
    const previous = ['completed', 'error', 'skipped'].map((status) => ({ uid: 'req-1', status }));
    state.collections[0].runnerResult = {
      info: { cancelTokenUid: 'run' }, items: [...previous, { uid: 'req-1', status }]
    };
    const result = collectionsReducer(state, runFolderEvent({
      collectionUid: 'col-1', type: 'testrun-ended', cancelTokenUid: 'run', cancelled: true
    }));
    expect(result.collections[0].runnerResult.items).toEqual([...previous, { uid: 'req-1', status: 'cancelled' }]);
  });

  test('ignores stale cancellation and progress events after a retry', () => {
    const state = makeState();
    state.collections[0].runnerResult = {
      info: { cancelTokenUid: 'retry', status: 'started' }, items: [{ uid: 'req-1', status: 'queued' }]
    };
    for (const type of ['request-sent', 'testrun-ended'] as const) {
      expect(collectionsReducer(state, runFolderEvent({
        collectionUid: 'col-1', itemUid: 'req-1', type, cancelTokenUid: 'old', cancelled: true
      }))).toBe(state);
    }
  });
});

test.each([true, false])('a received response stays available when the test phase ends (cancelled=%s)', (cancelled) => {
  const base = { collectionUid: 'col-1', itemUid: 'req-1', cancelTokenUid: 'run' };
  let state = makeState();
  for (const type of ['testrun-started', 'request-queued', 'request-sent', 'response-received'] as const) {
    state = collectionsReducer(state, runFolderEvent({ ...base, type, responseReceived: { status: 200 } }));
  }
  expect(state.collections[0].runnerResult.items[0].status).toBe('running');
  if (!cancelled) {
    state = collectionsReducer(state, runFolderEvent({ ...base, type: 'test-results', testResults: [] }));
  }
  state = collectionsReducer(state, runFolderEvent({ ...base, type: 'testrun-ended', cancelled }));
  expect(state.collections[0].runnerResult.items[0]).toMatchObject({
    status: cancelled ? 'cancelled' : 'completed', responseReceived: { status: 200 }
  });
});


describe('request-specific script result identity', () => {
  test.each([
    [testResultsReceived, 'testResults'],
    [assertionResultsReceived, 'assertionResults'],
    [preRequestTestResultsReceived, 'preRequestTestResults'],
    [postResponseTestResultsReceived, 'postResponseTestResults']
  ] as const)('%s ignores stale standalone results and preserves runner results', (receive, field) => {
    const key = { collectionUid: 'col-1', itemUid: 'req-1' };
    let state = collectionsReducer(makeState(), initRunRequestEvent({ ...key, requestUid: 'first' }));
    state = collectionsReducer(state, initRunRequestEvent({ ...key, requestUid: 'second' }));
    const current = [{ uid: 'current' }];
    state = collectionsReducer(state, receive({ ...key, requestUid: 'second', standalone: true, results: current }));
    expect(itemOf(state)[field]).toEqual(current);
    expect(collectionsReducer(state, receive({ ...key, requestUid: 'first', standalone: true, results: [{ uid: 'old' }] }))).toBe(state);
    const runner = [{ uid: 'runner' }];
    state = collectionsReducer(state, receive({ ...key, requestUid: 'runner-id', results: runner }));
    expect(itemOf(state)[field]).toEqual(runner);
  });
});

test('nested phase results belong to the current parent run and preserve independent child results', () => {
  const key = { collectionUid: 'col-1', itemUid: 'req-1' };
  const original = makeState();
  original.collections[0].items.push({
    uid: 'child', name: 'Child', type: 'http-request', request: { url: '' },
    requestUid: 'child-run', preRequestTestResults: [{ uid: 'child-own' }]
  });
  let state = collectionsReducer(original, initRunRequestEvent({ ...key, requestUid: 'parent-run' }));
  const nested = (requestUid: string, results: unknown[]) => ({
    collectionUid: 'col-1', itemUid: 'child', requestUid, standalone: true, results,
    nestedExecution: { parentItemUid: 'req-1', parentRequestUid: 'parent-run', pathname: 'Child.bru' }
  });
  state = collectionsReducer(state, preRequestTestResultsReceived(nested('nested-1', [{ uid: 'failed', status: 'fail' }])));
  state = collectionsReducer(state, postResponseTestResultsReceived(nested('nested-1', [{ uid: 'passed', status: 'pass' }])));
  state = collectionsReducer(state, preRequestTestResultsReceived(nested('nested-2', [{ uid: 'second', status: 'pass' }])));
  state = collectionsReducer(state, preRequestTestResultsReceived({
    ...key, requestUid: 'parent-run', standalone: true, results: [{ uid: 'parent-own' }]
  }));
  expect(itemOf(state).preRequestTestResults).toEqual([{ uid: 'parent-own' }]);
  expect(itemOf(state).nestedScriptTestResults).toEqual([
    { requestUid: 'nested-1', pathname: 'Child.bru', preRequest: [{ uid: 'failed', status: 'fail' }], postResponse: [{ uid: 'passed', status: 'pass' }] },
    { requestUid: 'nested-2', pathname: 'Child.bru', preRequest: [{ uid: 'second', status: 'pass' }] }
  ]);
  expect(state.collections[0].items[1]).toMatchObject({ requestUid: 'child-run', preRequestTestResults: [{ uid: 'child-own' }] });
  const cancelled = collectionsReducer(state, requestCancelled(key));
  expect(collectionsReducer(cancelled, postResponseTestResultsReceived(nested('nested-2', [{ uid: 'late' }])))).toBe(cancelled);
  const retry = collectionsReducer(state, initRunRequestEvent({ ...key, requestUid: 'retry' }));
  expect(itemOf(retry).nestedScriptTestResults).toEqual([]);
  expect(collectionsReducer(retry, preRequestTestResultsReceived(nested('nested-1', [{ uid: 'late' }])))).toBe(retry);
});

test('stores and clears the canonical proto selection', () => {
  const key = { collectionUid: 'col-1', itemUid: 'req-1' };
  const state = makeState({ uid: 'req-1', type: 'grpc-request', request: { url: 'grpc://test', protoPath: 'old.proto', body: { mode: 'grpc', grpc: [] } } });
  const selected = collectionsReducer(state, updateRequestProtoPath({ ...key, protoPath: 'new.proto' }));
  expect(itemOf(selected).draft.request.protoPath).toBe('new.proto');
  expect(itemOf(selected).draft.request.grpc).toBeUndefined();
  expect(itemOf(collectionsReducer(selected, updateRequestProtoPath({ ...key, protoPath: '' }))).draft.request.protoPath).toBe('');
});
