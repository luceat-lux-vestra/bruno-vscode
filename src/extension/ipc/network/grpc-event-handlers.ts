
// @ts-expect-error - GrpcClient may not be exported in types
import { GrpcClient } from '@usebruno/requests';
import { cloneDeep, each, get } from 'lodash';
import path from 'path';
import { createHmac, randomBytes } from 'node:crypto';
import { registerHandler, sendToWebview } from '../handlers';
import { interpolateVars } from './interpolate-vars';
import { getEnvVars, getTreePathFromCollectionToItem, mergeHeaders, mergeScripts, mergeVars, mergeAuth } from '../../utils/collection';
import { getCertsAndProxyConfig } from './cert-utils';
import { getPreferences } from '../../store/preferences';
import { getRuntimeVariables } from '../../store/runtime-variables';
import { setAuthHeaders, applyWsseHeader } from './prepare-request';
import { interpolateString } from './interpolate-string';

interface GrpcBody {
  mode?: string;
  grpc?: string;
}

interface GrpcRequestItem {
  uid: string;
  draft?: {
    request?: GrpcRequestData;
  };
  request?: GrpcRequestData;
}

interface GrpcRequestData {
  url: string;
  method?: string;
  methodType?: string;
  protoPath?: string;
  headers?: Array<{ name: string; value: string; enabled?: boolean }>;
  body?: GrpcBody;
  vars?: unknown;
  collectionVariables?: Record<string, unknown>;
  folderVariables?: Record<string, unknown>;
  requestVariables?: Record<string, unknown>;
  globalEnvironmentVariables?: Record<string, unknown>;
  oauth2CredentialVariables?: Record<string, string>;
  auth?: unknown;
  script?: unknown;
}

interface Collection {
  uid: string;
  pathname: string;
  draft?: {
    root?: unknown;
    brunoConfig?: {
      scripts?: { flow?: string };
      clientCertificates?: { certs?: ClientCertConfig[] };
    };
  };
  root?: unknown;
  brunoConfig?: {
    scripts?: { flow?: string };
    clientCertificates?: { certs?: ClientCertConfig[] };
    protobuf?: { importPaths?: Array<{ path: string; enabled?: boolean }> };
  };
  globalEnvironmentVariables?: Record<string, string>;
  oauth2Credentials?: unknown;
  promptVariables?: Record<string, string>;
}

interface ClientCertConfig {
  domain?: string;
  type?: string;
  certFilePath?: string;
  keyFilePath?: string;
}

interface Environment {
  variables?: Array<{ name: string; value: string; enabled?: boolean }>;
}

interface PreparedGrpcRequest {
  uid: string;
  mode?: string;
  method?: string;
  methodType?: string;
  url: string;
  headers: Record<string, string>;
  processEnvVars: Record<string, string>;
  envVars: Record<string, unknown>;
  runtimeVariables: Record<string, unknown>;
  promptVariables: Record<string, string>;
  body?: GrpcBody;
  protoPath?: string;
  vars?: unknown;
  collectionVariables?: Record<string, unknown>;
  folderVariables?: Record<string, unknown>;
  requestVariables?: Record<string, unknown>;
  globalEnvironmentVariables?: Record<string, unknown>;
  oauth2CredentialVariables?: Record<string, string>;
  oauth2?: unknown;
  oauth2Credentials?: unknown;
}

const processHeaders = (headers: Record<string, string | Buffer>): void => {
  Object.entries(headers).forEach(([key, value]) => {
    if (key?.toLowerCase().endsWith('-bin') && typeof value === 'string') {
      headers[key] = Buffer.from(value, 'base64');
    }
  });
};

const prepareGrpcRequest = async (
  item: GrpcRequestItem,
  collection: Collection,
  environment: Environment | null,
  runtimeVariables: Record<string, unknown>
): Promise<PreparedGrpcRequest> => {
  const request = item.draft ? item.draft.request : item.request;
  if (!request) {
    throw new Error('No request found in item');
  }

  const collectionRoot = collection?.draft?.root ? get(collection, 'draft.root', {}) : get(collection, 'root', {});
  const headers: Record<string, string> = {};
  const url = request.url;
  const { promptVariables = {} } = collection;

  const scriptFlow = collection?.brunoConfig?.scripts?.flow ?? 'sandwich';
  const requestTreePath = getTreePathFromCollectionToItem(collection as never, item as never);
  if (requestTreePath && requestTreePath.length > 0) {
    mergeAuth(collection as never, request as never, requestTreePath);
    mergeHeaders(collection as never, request as never, requestTreePath);
    mergeScripts(collection as never, request as never, requestTreePath, scriptFlow);
    mergeVars(collection as never, request as never, requestTreePath);
    (request as GrpcRequestData).globalEnvironmentVariables = collection?.globalEnvironmentVariables;
  }

  each(get(request, 'headers', []), (h: { enabled?: boolean; name: string; value: string }) => {
    if (h.enabled && h.name.length > 0) {
      headers[h.name] = h.value;
    }
  });

  const processEnvVars: Record<string, string> = {}; // VS Code doesn't have process env vars like Electron
  const envVars = getEnvVars(environment as never);

  let grpcRequest: PreparedGrpcRequest = {
    uid: item.uid,
    mode: request.body?.mode,
    method: request.method,
    methodType: request.methodType,
    url,
    headers,
    processEnvVars,
    envVars,
    runtimeVariables,
    promptVariables,
    body: request.body,
    protoPath: request.protoPath,
    vars: request.vars,
    collectionVariables: request.collectionVariables,
    folderVariables: request.folderVariables,
    requestVariables: request.requestVariables,
    globalEnvironmentVariables: request.globalEnvironmentVariables,
    oauth2CredentialVariables: request.oauth2CredentialVariables
  };

  grpcRequest = setAuthHeaders(grpcRequest as never, request as never, collectionRoot as never) as unknown as PreparedGrpcRequest;

  // Interpolate variables
  interpolateVars(grpcRequest as never, {
    envVars,
    runtimeVariables,
    processEnvVars,
    promptVariables,
    collectionVariables: request.collectionVariables,
    folderVariables: request.folderVariables,
    requestVariables: request.requestVariables,
    globalEnvironmentVariables: request.globalEnvironmentVariables
  });

  applyWsseHeader(grpcRequest);

  processHeaders(grpcRequest.headers as Record<string, string | Buffer>);

  return grpcRequest;
};

/**
 * Configure gRPC request with OAuth2 if needed
 */
const configureRequest = async (
  grpcRequest: PreparedGrpcRequest,
  _request: GrpcRequestItem,
  _collection: Collection,
  _envVars: Record<string, unknown>,
  _runtimeVariables: Record<string, unknown>,
  _processEnvVars: Record<string, string>,
  _promptVariables: Record<string, string>,
  _certsAndProxyConfig: Record<string, unknown>
): Promise<void> => {
  // OAuth2 configuration would go here - similar to bruno-electron
  // For now, we skip OAuth2 as it's a deferred feature
  if (grpcRequest.oauth2) {
    console.warn('OAuth2 for gRPC is not yet implemented');
  }
};

let grpcClient: GrpcClient | null = null;

const createSendEvent = () => {
  return (eventName: string, ...args: unknown[]) => {
    sendToWebview(eventName, ...args);
  };
};

const safeParseJSON = (str: string): unknown => {
  try {
    return JSON.parse(str);
  } catch {
    return str;
  }
};

const safeStringifyJSON = (obj: unknown): string => {
  try {
    return JSON.stringify(obj);
  } catch {
    return String(obj);
  }
};

const registerGrpcEventHandlers = (): void => {
  const sendEvent = createSendEvent();
  grpcClient = new GrpcClient(sendEvent);

  // The shared client indexes codecs only by RPC path. Keep discovery
  // results by source, and install the selected codec immediately before
  // dispatch (startConnection captures it before its first await). Only
  // reflection is cached across operations: the local loader does not expose
  // an atomic identity for the complete transitive proto import graph.
  const maxCachedSources = 32;
  // Opaque per-host identity: do not expose a guessable hash of authentication metadata.
  const reflectionSourceSecret = randomBytes(32);
  type SourceEntry = { generation: number; methods: Map<string, unknown>; descriptors: unknown };
  const sourceMethods = new Map<string, SourceEntry>();
  // Only retain ordering watermarks while there is outstanding work for
  // this source. A cache eviction must not make an older result current.
  type PendingDiscovery = { count: number; published: number; latest?: SourceEntry };
  const pendingDiscoveries = new Map<string, PendingDiscovery>();
  let discoveryGeneration = 0;
  // Preserve the selected path, including chained symlinks, for the loader.
  const resolveProtoPath = (filePath: string, basePath: string) => {
    if (!filePath.trim()) {
      throw new Error('A proto path is required');
    }

    return path.resolve(basePath, filePath);
  };
  // Empty import entries are not directories. Keep the selected proto path
  // strict, but ignore blank imports consistently for discovery and invocation.
  const resolveImportDirs = (directories: string[], basePath: string) =>
    (Array.isArray(directories) ? directories : [])
      .filter((directory) => typeof directory === 'string' && directory.trim())
      .map((directory) => resolveProtoPath(directory, basePath));
  const protoImportDirs = (collection: Collection) => {
    const entries = collection.brunoConfig?.protobuf?.importPaths;

    return resolveImportDirs((Array.isArray(entries) ? entries : [])
      .filter((entry) => entry?.enabled).map((entry) => entry.path), collection.pathname);
  };
  // This key orders overlapping loads only; it is never a filesystem identity.
  const protoSource = (filePath: string, includeDirs: string[]) =>
    'proto:' + JSON.stringify([filePath, ...includeDirs]);
  const reflectionSource = (request: Pick<PreparedGrpcRequest, 'url' | 'headers'>, collectionUid: string, tls: Record<string, unknown>) =>
    'reflection:' + createHmac('sha256', reflectionSourceSecret).update(JSON.stringify([
      collectionUid, request.url,
      // Stable sorting groups equivalent header names without reordering collisions.
      Object.entries(request.headers).sort(([left], [right]) => {
        const a = left.toLowerCase();
        const b = right.toLowerCase();

        return a < b ? -1 : a > b ? 1 : 0;
      }), tls
    ])).digest('hex');
  const cachedMethods = (source: string) => {
    const entry = sourceMethods.get(source);
    if (entry) {
      sourceMethods.delete(source);
      sourceMethods.set(source, entry);
    }

    return entry;
  };
  const discoverSource = async (
    source: string, discovery: GrpcClient, load: () => Promise<unknown>, signal?: AbortSignal,
    transient = false
  ): Promise<SourceEntry> => {
    const generation = ++discoveryGeneration;
    const pending: PendingDiscovery = pendingDiscoveries.get(source) ?? { count: 0, published: 0 };
    pending.count++;
    pendingDiscoveries.set(source, pending);
    try {
      signal?.throwIfAborted();
      const operation = load();
      // Settle the caller on cancellation without publishing a late result.
      // The shared package does not expose cancellation of the underlying reflection RPC.
      let onAbort: (() => void) | undefined;
      let descriptors: unknown;
      try {
        descriptors = signal ? await Promise.race([
          operation,
          new Promise<never>((_, reject) => {
            onAbort = () => reject(signal.reason);
            signal.addEventListener('abort', onAbort, { once: true });
            if (signal.aborted) {
              onAbort();
            }
          })
        ]) : await operation;
      } finally {
        if (onAbort) {
          signal?.removeEventListener('abort', onAbort);
        }
      }
      signal?.throwIfAborted();
      if (pending.published > generation) {
        const current = transient ? pending.latest : cachedMethods(source);
        if (current && current.generation >= pending.published) {
          return current;
        }
        // The newer codec has been evicted. Never resurrect the older one.
        throw new Error('gRPC discovery was superseded; refresh the methods and retry');
      }
      const entry = { generation, methods: new Map<string, unknown>(discovery.methods), descriptors };
      pending.published = generation;
      if (transient) {
        // Keep the winning result only while another load overlaps it.
        pending.latest = entry;
      } else {
        sourceMethods.delete(source);
        sourceMethods.set(source, entry);
        while (sourceMethods.size > maxCachedSources) {
          const oldest = sourceMethods.keys().next().value;
          if (oldest !== undefined) {
            sourceMethods.delete(oldest);
          }
        }
      }
      return entry;
    } finally {
      if (--pending.count === 0) {
        pendingDiscoveries.delete(source);
      }
    }
  };

  const resolveMethod = async (
    request: Pick<PreparedGrpcRequest, 'protoPath' | 'url' | 'headers'>, collection: Collection, tls: Record<string, unknown>,
    method: string, signal?: AbortSignal
  ) => {
    const protoPath = request.protoPath
      ? resolveProtoPath(request.protoPath, collection.pathname) : undefined;
    const includeDirs = protoPath ? protoImportDirs(collection) : [];
    const source = protoPath ? protoSource(protoPath, includeDirs) : reflectionSource(request, collection.uid, tls);
    let methods = protoPath ? undefined : cachedMethods(source)?.methods;
    if (!methods?.has(method)) {
      const discovery = new GrpcClient(() => {});
      const entry = await discoverSource(source, discovery, () => protoPath
        ? discovery.loadMethodsFromProtoFile(protoPath, includeDirs)
        : discovery.loadMethodsFromReflection({
          request,
          collectionUid: collection.uid,
          ...tls,
          sendEvent: () => {}
        }), signal, Boolean(protoPath));
      signal?.throwIfAborted();
      methods = entry.methods;
    }
    const definition = methods.get(method);
    if (!definition) {
      throw new Error(`Method ${method} not found, please refresh the methods`);
    }

    return definition;
  };

  const pendingStarts = new Map<string, AbortController>();
  registerHandler('grpc:start-connection', async (args) => {
    const [params] = args as [{
      request: GrpcRequestItem;
      collection: Collection;
      environment: Environment | null;
      runtimeVariables: Record<string, string>;
    }];

    const { request, collection, environment } = params;
    const runtimeVariables = getRuntimeVariables(collection.uid);

    pendingStarts.get(request.uid)?.abort();
    const start = new AbortController();
    pendingStarts.set(request.uid, start);
    try {
      const requestCopy = cloneDeep(request);
      const preparedRequest = await prepareGrpcRequest(requestCopy, collection, environment, runtimeVariables);

      const protocolRegex = /^([-+\w]{1,25})(:?\/\/|:)/;
      if (!protocolRegex.test(preparedRequest.url)) {
        preparedRequest.url = `http://${preparedRequest.url}`;
      }

      const certsAndProxyConfig = await getCertsAndProxyConfig({
        collectionUid: collection.uid,
        collection: collection as never,
        request: preparedRequest as never,
        envVars: preparedRequest.envVars,
        runtimeVariables,
        processEnvVars: preparedRequest.processEnvVars,
        collectionPath: collection.pathname,
        globalEnvironmentVariables: collection.globalEnvironmentVariables
      });

      await configureRequest(
        preparedRequest,
        requestCopy,
        collection,
        preparedRequest.envVars,
        runtimeVariables,
        preparedRequest.processEnvVars,
        preparedRequest.promptVariables,
        certsAndProxyConfig
      );

      start.signal.throwIfAborted();
      const { httpsAgentRequestFields } = certsAndProxyConfig;

      const verifyOptions = {
        rejectUnauthorized: httpsAgentRequestFields.rejectUnauthorized !== false
      };

      const rootCertificate = httpsAgentRequestFields.ca;
      const privateKey = httpsAgentRequestFields.key;
      const certificateChain = httpsAgentRequestFields.cert;
      const passphrase = httpsAgentRequestFields.passphrase;
      const pfx = httpsAgentRequestFields.pfx;

      const requestSent = {
        type: 'request',
        url: preparedRequest.url,
        method: preparedRequest.method,
        methodType: preparedRequest.methodType,
        headers: preparedRequest.headers,
        body: preparedRequest.body,
        timestamp: Date.now()
      };

      const client = grpcClient!;
      const tls = { rootCertificate, privateKey, certificateChain, passphrase, pfx, verifyOptions };
      const method = preparedRequest.method;
      if (!method) {
        throw new Error('A gRPC method is required');
      }
      // In @usebruno/requests 0.23.0 startConnection refreshes missing methods
      // asynchronously and skips onBeforeMessageSend for client and bidi streams.
      // Discover in isolation so a late refresh cannot replace a live call or its codec.
      const definition = await resolveMethod(preparedRequest, collection, tls, method, start.signal);
      start.signal.throwIfAborted();
      // Dispatch uses the codec's streaming flags, which may differ from a stale picker.
      const codec = definition as { requestStream?: boolean; responseStream?: boolean };
      const methodType = codec.requestStream
        ? (codec.responseStream ? 'bidi-streaming' : 'client-streaming')
        : (codec.responseStream ? 'server-streaming' : 'unary');
      preparedRequest.methodType = methodType;
      requestSent.methodType = methodType;
      client.methods.set(method, definition);

      await client.startConnection({
        request: preparedRequest,
        collection,
        ...tls,
        onBeforeMessageSend: () => start.signal.throwIfAborted()
      });

      if (start.signal.aborted) {
        return { success: false };
      }
      sendEvent('grpc:request', preparedRequest.uid, collection.uid, requestSent);

      return { success: true };
    } catch (error) {
      if (start.signal.aborted) {
        return { success: false };
      }
      console.error('Error starting gRPC connection:', error);
      if (error instanceof Error) {
        sendEvent('grpc:error', request.uid, collection.uid, { error: error.message });
        throw error;
      }
      sendEvent('grpc:error', request.uid, collection.uid, { error: String(error) });
      return { success: false, error: String(error) };
    } finally {
      if (pendingStarts.get(request.uid) === start) {
        pendingStarts.delete(request.uid);
      }
    }
  });

  registerHandler('grpc:get-active-connections', async () => {
    try {
      const activeConnectionIds = grpcClient?.getActiveConnectionIds() || [];
      return { success: true, activeConnectionIds };
    } catch (error) {
      console.error('Error getting active connections:', error);
      return { success: false, error: (error as Error).message, activeConnectionIds: [] };
    }
  });

  registerHandler('grpc:send-message', async (args) => {
    const [requestId, collectionUid, message] = args as [string, string, unknown];

    try {
      grpcClient?.sendMessage(requestId, collectionUid, message);
      sendEvent('grpc:message', requestId, collectionUid, message);
      return { success: true };
    } catch (error) {
      console.error('Error sending gRPC message:', error);
      return { success: false, error: (error as Error).message };
    }
  });

  // End a streaming request
  registerHandler('grpc:end-request', async (args) => {
    const [params] = args as [{ requestId?: string }];

    try {
      const { requestId } = params || {};
      if (!requestId) {
        throw new Error('Request ID is required');
      }
      grpcClient?.end(requestId);
      return { success: true };
    } catch (error) {
      console.error('Error ending gRPC stream:', error);
      return { success: false, error: (error as Error).message };
    }
  });

  registerHandler('grpc:cancel-request', async (args) => {
    const [params] = args as [{ requestId?: string }];

    try {
      const { requestId } = params || {};
      if (!requestId) {
        throw new Error('Request ID is required');
      }
      pendingStarts.get(requestId)?.abort();
      grpcClient?.cancel(requestId);
      return { success: true };
    } catch (error) {
      console.error('Error cancelling gRPC request:', error);
      return { success: false, error: (error as Error).message };
    }
  });

  registerHandler('grpc:load-methods-reflection', async (args) => {
    const [params] = args as [{
      request: GrpcRequestItem;
      collection: Collection;
      environment: Environment | null;
      runtimeVariables: Record<string, string>;
      refresh?: boolean;
    }];

    const { request, collection, environment } = params;
    const runtimeVariables = getRuntimeVariables(collection.uid);

    try {
      const requestCopy = cloneDeep(request);
      const preparedRequest = await prepareGrpcRequest(requestCopy, collection, environment, runtimeVariables);

      const protocolRegex = /^([-+\w]{1,25})(:?\/\/|:)/;
      if (!protocolRegex.test(preparedRequest.url)) {
        preparedRequest.url = `http://${preparedRequest.url}`;
      }

      const certsAndProxyConfig = await getCertsAndProxyConfig({
        collectionUid: collection.uid,
        collection: collection as never,
        request: preparedRequest as never,
        envVars: preparedRequest.envVars,
        runtimeVariables,
        processEnvVars: preparedRequest.processEnvVars,
        collectionPath: collection.pathname,
        globalEnvironmentVariables: collection.globalEnvironmentVariables
      });

      await configureRequest(
        preparedRequest,
        requestCopy,
        collection,
        preparedRequest.envVars,
        runtimeVariables,
        preparedRequest.processEnvVars,
        preparedRequest.promptVariables,
        certsAndProxyConfig
      );

      const { httpsAgentRequestFields } = certsAndProxyConfig;

      const verifyOptions = {
        rejectUnauthorized: httpsAgentRequestFields.rejectUnauthorized !== false
      };

      const rootCertificate = httpsAgentRequestFields.ca;
      const privateKey = httpsAgentRequestFields.key;
      const certificateChain = httpsAgentRequestFields.cert;
      const passphrase = httpsAgentRequestFields.passphrase;
      const pfx = httpsAgentRequestFields.pfx;

      // Reflection is method discovery, not an invocation. Its failures are
      // returned via { success: false, error } (shown as a toast), so suppress
      // `grpc:error` here — otherwise it paints a bogus status on the response
      // pane that lingers until a real invocation overwrites it.
      const reflectionSendEvent = (eventName: string, ...eventArgs: unknown[]) => {
        if (eventName === 'grpc:error') {
          return;
        }
        sendEvent(eventName, ...eventArgs);
      };

      const tls = { rootCertificate, privateKey, certificateChain, passphrase, pfx, verifyOptions };
      const source = reflectionSource(preparedRequest, collection.uid, tls);
      const discovery = new GrpcClient(reflectionSendEvent);
      try {
        const entry = (params.refresh === false && cachedMethods(source)) || await discoverSource(source, discovery, () => discovery.loadMethodsFromReflection({
          request: preparedRequest as never,
          collectionUid: collection.uid,
          ...tls,
          sendEvent: reflectionSendEvent
        }));

        return { success: true, sourceId: source, methods: safeParseJSON(safeStringifyJSON(entry.descriptors)) };
      } catch (error) {
        // Only the host can identify a matching resolved URL, headers and TLS.
        // Never restore descriptors based on a raw renderer URL alone.
        const cached = cachedMethods(source);

        return {
          success: false,
          sourceId: source,
          error: (error as Error).message,
          ...(cached ? { methods: safeParseJSON(safeStringifyJSON(cached.descriptors)) } : {})
        };
      }
    } catch (error) {
      console.error('Error loading gRPC methods from reflection:', error);
      return { success: false, error: (error as Error).message };
    }
  });

  registerHandler('grpc:load-methods-proto', async (args) => {
    const [params] = args as [{ filePath: string; includeDirs?: string[]; basePath?: string }];

    const { filePath, includeDirs, basePath = process.cwd() } = params;

    try {
      const absolutePath = resolveProtoPath(filePath, basePath);
      const imports = resolveImportDirs(includeDirs ?? [], basePath);
      const source = protoSource(absolutePath, imports);
      const discovery = new GrpcClient(() => {});
      const entry = await discoverSource(
        source, discovery, () => discovery.loadMethodsFromProtoFile(absolutePath, imports),
        undefined, true
      );
      return { success: true, methods: safeParseJSON(safeStringifyJSON(entry.descriptors)) };
    } catch (error) {
      console.error('Error loading gRPC methods from proto file:', error);
      return { success: false, error: (error as Error).message };
    }
  });

  // Generate a sample gRPC message based on method path
  registerHandler('grpc:generate-sample-message', async (args) => {
    const [params] = args as [{
      methodPath: string; existingMessage?: string; options?: Record<string, unknown>;
      request?: GrpcRequestItem; collection?: Collection; environment?: Environment | null;
    }];

    const { methodPath, existingMessage, options = {}, request, collection, environment } = params;

    try {
      let methodMetadata = options.methodMetadata;
      if (request && collection) {
        const raw = request.draft ? request.draft.request : request.request;
        if (!raw || raw.method !== methodPath) {
          throw new Error('Selected gRPC method changed; retry sample generation');
        }
        if (raw.protoPath) {
          // Local schema generation does not require transport credentials.
          methodMetadata = await resolveMethod({ protoPath: raw.protoPath, url: raw.url, headers: {} }, collection, {}, methodPath);
        } else {
          const runtimeVariables = getRuntimeVariables(collection.uid);
          // Preparation mutates the active request, not the item metadata.
          const requestCopy = { uid: request.uid, request: cloneDeep(raw) };
          const prepared = await prepareGrpcRequest(requestCopy, collection, environment ?? null, runtimeVariables);
          if (prepared.method !== methodPath) {
            throw new Error('Selected gRPC method changed; retry sample generation');
          }
          const protocolRegex = /^([-+\w]{1,25})(:?\/\/|:)/;
          if (!protocolRegex.test(prepared.url)) {
            prepared.url = `http://${prepared.url}`;
          }
          const certsAndProxyConfig = await getCertsAndProxyConfig({
            collectionUid: collection.uid,
            collection: collection as never,
            request: prepared as never,
            envVars: prepared.envVars,
            runtimeVariables,
            processEnvVars: prepared.processEnvVars,
            collectionPath: collection.pathname,
            globalEnvironmentVariables: collection.globalEnvironmentVariables
          });
          await configureRequest(
            prepared, requestCopy, collection, prepared.envVars, runtimeVariables,
            prepared.processEnvVars, prepared.promptVariables, certsAndProxyConfig
          );
          const fields = certsAndProxyConfig.httpsAgentRequestFields;
          const tls = {
            rootCertificate: fields.ca, privateKey: fields.key, certificateChain: fields.cert,
            passphrase: fields.passphrase, pfx: fields.pfx,
            verifyOptions: { rejectUnauthorized: fields.rejectUnauthorized !== false }
          };
          // Never trust a renderer URL/path-only metadata cache for a contextual
          // request. Resolve the same source and method as invocation.
          methodMetadata = await resolveMethod(prepared, collection, tls, methodPath);
        }
      }
      if (!methodMetadata) {
        throw new Error('gRPC sample generation requires method metadata or request context');
      }
      const result = grpcClient?.generateSampleMessage(methodPath, {
        ...options, methodMetadata,
        existingMessage: existingMessage ? safeParseJSON(existingMessage) : null
      });

      if (!result?.success) {
        return {
          success: false,
          error: result?.error || 'Failed to generate sample message'
        };
      }

      return {
        success: true,
        message: JSON.stringify(result.message, null, 2)
      };
    } catch (error) {
      console.error('Error generating gRPC sample message:', error);
      return {
        success: false,
        error: (error as Error).message || 'Failed to generate sample message'
      };
    }
  });

  // Generate grpcurl command for a request
  registerHandler('grpc:generate-grpcurl', async (args) => {
    const [params] = args as [{
      request: GrpcRequestItem;
      collection: Collection;
      environment: Environment | null;
      runtimeVariables: Record<string, string>;
    }];

    const { request, collection, environment } = params;
    const runtimeVariables = getRuntimeVariables(collection.uid);

    try {
      const requestCopy = cloneDeep(request);
      const preparedRequest = await prepareGrpcRequest(requestCopy, collection, environment, runtimeVariables);

      const protocolRegex = /^([-+\w]{1,25})(:?\/\/|:)/;
      if (!protocolRegex.test(preparedRequest.url)) {
        preparedRequest.url = `http://${preparedRequest.url}`;
      }

      const interpolationOptions = {
        envVars: preparedRequest.envVars,
        runtimeVariables,
        processEnvVars: preparedRequest.processEnvVars
      };

      let caCertFilePath: string | undefined;
      let certFilePath: string | undefined;
      let keyFilePath: string | undefined;

      const preferences = getPreferences();
      if (preferences?.request?.customCaCertificate?.enabled && preferences.request.customCaCertificate.filePath) {
        caCertFilePath = preferences.request.customCaCertificate.filePath;
      }

      const clientCertConfig = collection.draft?.brunoConfig
        ? get(collection, 'draft.brunoConfig.clientCertificates.certs', [])
        : get(collection, 'brunoConfig.clientCertificates.certs', []);

      for (const clientCert of clientCertConfig as ClientCertConfig[]) {
        const domain = interpolateString(clientCert?.domain || '', interpolationOptions);
        const type = clientCert?.type || 'cert';
        if (domain) {
          const hostRegex = '^(https:\\/\\/|grpc:\\/\\/|grpcs:\\/\\/)' + domain.replaceAll('.', '\\.').replaceAll('*', '.*');
          const requestUrl = interpolateString(preparedRequest.url, interpolationOptions);
          if (requestUrl.match(hostRegex)) {
            if (type === 'cert') {
              certFilePath = interpolateString(clientCert?.certFilePath || '', interpolationOptions);
              certFilePath = path.isAbsolute(certFilePath) ? certFilePath : path.join(collection.pathname, certFilePath);
              keyFilePath = interpolateString(clientCert?.keyFilePath || '', interpolationOptions);
              keyFilePath = path.isAbsolute(keyFilePath) ? keyFilePath : path.join(collection.pathname, keyFilePath);
            }
          }
        }
      }

      // Generate the grpcurl command
      const command = grpcClient?.generateGrpcurlCommand({
        request: preparedRequest as never,
        collectionPath: collection.pathname,
        certificates: {
          ca: caCertFilePath,
          cert: certFilePath,
          key: keyFilePath
        }
      });

      return { success: true, command };
    } catch (error) {
      console.error('Error generating grpcurl command:', error);
      return { success: false, error: (error as Error).message };
    }
  });

};

export { registerGrpcEventHandlers, grpcClient };
