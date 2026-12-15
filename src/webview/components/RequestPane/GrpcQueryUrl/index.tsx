import React, { useState, useEffect, useLayoutEffect, useRef, useMemo } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { requestUrlChanged, updateRequestMethod, updateRequestProtoPath } from 'providers/ReduxStore/slices/collections';
import { saveRequest, generateGrpcurlCommand } from 'providers/ReduxStore/slices/collections/actions';
import { useTheme } from 'providers/Theme';
import SingleLineEditor from 'components/SingleLineEditor/index';
import { isMacOS } from 'utils/common/platform';
import StyledWrapper from './StyledWrapper';
import {
  IconX,
  IconCheck,
  IconRefresh,
  IconDeviceFloppy,
  IconArrowRight,
  IconCode
} from '@tabler/icons';
import toast from 'react-hot-toast';
import {
  cancelGrpcConnection,
  endGrpcConnection
} from 'utils/network/index';
import GrpcurlModal from './GrpcurlModal';
import { debounce } from 'lodash';
import useReflectionManagement from 'hooks/useReflectionManagement/index';
import useProtoFileManagement from 'hooks/useProtoFileManagement/index';
import MethodDropdown from './MethodDropdown';
import ProtoFileDropdown from './ProtoFileDropdown';

interface STREAMING_METHOD_TYPESProps {
  item?: React.ReactNode;
  collection?: React.ReactNode;
  handleRun?: (...args: unknown[]) => void;
  path?: unknown;
  type?: unknown;
}


const STREAMING_METHOD_TYPES = ['client-streaming', 'server-streaming', 'bidi-streaming'];
const CLIENT_STREAMING_METHOD_TYPES = ['client-streaming', 'bidi-streaming'];

const GrpcQueryUrl = ({
  item,
  collection,
  handleRun
}: any) => {
  const { theme, storedTheme } = useTheme();
  const dispatch = useDispatch();
  const effectiveRequest = item.draft?.request ?? item.request;
  const method = effectiveRequest?.method;
  const type = effectiveRequest?.methodType;
  const url = effectiveRequest?.url ?? '';
  const isMac = isMacOS();
  const saveShortcut = isMac ? 'Cmd + S' : 'Ctrl + S';
  const editorRef = useRef(null);
  const isConnectionActive = useSelector((state: any) => state.collections.activeConnections.includes(item.uid));

  const [grpcMethods, setGrpcMethods] = useState([]);
  const [isLoadingMethods, setIsLoadingMethods] = useState(false);
  const reflectionSnapshot = useRef<{ sourceId: string; methods: any[] } | null>(null);
  const connectionActiveRef = useRef(isConnectionActive);
  useLayoutEffect(() => {
    connectionActiveRef.current = isConnectionActive;
  }, [isConnectionActive]);
  const selectedGrpcMethod = method ? { path: method, type } : null;
  // Read the latest committed request rather than a discovery's captured selection.
  const selectedMethodRef = useRef(selectedGrpcMethod);
  useLayoutEffect(() => {
    selectedMethodRef.current = selectedGrpcMethod;
  }, [method, type]);
  const [isReflectionMode, setIsReflectionMode] = useState(false);
  const storedProtoPath = (item.draft?.request ?? item.request)?.protoPath ?? '';
  const [protoFilePath, setProtoFilePath] = useState(storedProtoPath);
  const [showGrpcurlModal, setShowGrpcurlModal] = useState(false);
  const [grpcurlCommand, setGrpcurlCommand] = useState('');
  const [showProtoDropdown, setShowProtoDropdown] = useState(false);

  const methodDropdownRef = useRef(null);
  const protoDropdownRef = useRef(null);
  const selectedProtoPathRef = useRef(protoFilePath);
  const explicitProtoModeRef = useRef(Boolean(protoFilePath));
  const methodLoadGeneration = useRef(0);
  const loadedMethodGeneration = useRef(-1);
  const reflectionUrlRef = useRef(url.trim());
  // Match the persisted import configuration used by the host and network loader.
  const importPaths = collection.brunoConfig?.protobuf?.importPaths;
  const protoImportContext = JSON.stringify([collection.pathname,
    ...(Array.isArray(importPaths) ? importPaths : [])
      .filter((entry: any) => entry?.enabled && typeof entry.path === 'string' && entry.path.trim())
      .map((entry: { path: string }) => entry.path)
  ]);
  const loadedProtoImportContext = useRef(protoImportContext);

  const protoFileManagement = useProtoFileManagement(collection);
  const reflectionManagement = useReflectionManagement(item, collection.uid);

  const updateSelectedMethod = ({ path, type }: any) => {
    selectedMethodRef.current = path ? { path, type } : null;
    dispatch(updateRequestMethod({
      method: path,
      methodType: type,
      itemUid: item.uid,
      collectionUid: collection.uid
    }));
  };

  const onMethodSelect = ({ path, type }: any) => {
    if (connectionActiveRef.current) {
      cancelGrpcConnection(item.uid)
        .then(() => {
          toast.success('gRPC connection cancelled');
        })
        .catch((err: any) => {
          console.error('Failed to cancel gRPC connection:', err);
        });
    }

    updateSelectedMethod({ path, type });
  };

  const onMethodDropdownCreate = (ref: any) => methodDropdownRef.current = ref;
  const onProtoDropdownCreate = (ref: any) => protoDropdownRef.current = ref;

  const runningMethodType = isConnectionActive ? item.requestSent?.methodType ?? type : type;
  const isStreamingMethod = STREAMING_METHOD_TYPES.includes(runningMethodType);
  const isClientStreamingMethod = CLIENT_STREAMING_METHOD_TYPES.includes(runningMethodType);

  const onSave = () => {
    dispatch(saveRequest(item.uid, collection.uid));
  };

  const onUrlChange = (value: any) => {
    if (!editorRef.current?.editor) return;
    const editor = editorRef.current.editor;
    const cursor = editor.getCursor();

    const finalUrl = value.trim();
    reflectionUrlRef.current = finalUrl;

    dispatch(
      requestUrlChanged({
        itemUid: item.uid,
        collectionUid: collection.uid,
        url: finalUrl
      })
    );

    if (finalUrl !== value) {
      setTimeout(() => {
        if (editor) {
          editor.setCursor(cursor);
        }
      }, 0);
    }

    if (!selectedProtoPathRef.current && !explicitProtoModeRef.current) {
      // Invalidate the old endpoint immediately, not after the debounce.
      const generation = ++methodLoadGeneration.current;
      setIsLoadingMethods(false);
      reflectionSnapshot.current = null;
      setGrpcMethods([]);
      debouncedReflection.cancel();
      if (finalUrl) {
        setIsReflectionMode(true);
        debouncedReflection(finalUrl, generation);
      }
    }
  };

  const reconcileSelection = (methods: Array<{ path?: unknown; type?: unknown }>) => {
    const selected = selectedMethodRef.current;
    // Preserve the active stream's selected type and controls until it ends.
    if (connectionActiveRef.current || !selected || !methods.length) {
      return;
    }
    const current = methods.find((descriptor) => descriptor.path === selected.path);
    if (!current) {
      updateSelectedMethod({ path: '', type: '' });
    } else if (current.type !== selected.type) {
      updateSelectedMethod({ path: selected.path, type: current.type });
    }
  };

  useEffect(() => {
    if (!isConnectionActive && loadedMethodGeneration.current === methodLoadGeneration.current) {
      reconcileSelection(grpcMethods);
    }
  }, [isConnectionActive]);

  const handleReflection = async (url: any, isManualRefresh = false) => {
    const generation = ++methodLoadGeneration.current;
    const previous = isManualRefresh ? reflectionSnapshot.current : null;
    if (!isManualRefresh) {
      reflectionSnapshot.current = null;
    }
    setGrpcMethods([]);
    const endpoint = url?.trim();
    reflectionUrlRef.current = endpoint ?? '';
    if (!endpoint) {
      setIsLoadingMethods(false);
      return;
    }
    setIsLoadingMethods(true);
    const { methods, error, sourceId } = await reflectionManagement.loadMethodsFromReflection(endpoint, isManualRefresh);
    if (generation !== methodLoadGeneration.current) {
      return;
    }
    setIsLoadingMethods(false);

    if (error) {
      toast.error(`Failed to load gRPC methods: ${typeof error === 'string' ? error : (error as Error).message || 'Unknown error'}`);
      // After eviction, retain the previous list only if the host confirms its resolved identity.
      const fallback = methods.length ? methods : sourceId && previous?.sourceId === sourceId ? previous.methods : [];
      reflectionSnapshot.current = sourceId && fallback.length ? { sourceId, methods: fallback } : null;
      loadedMethodGeneration.current = generation;
      setGrpcMethods(fallback);
      reconcileSelection(fallback);

      return;
    }

    reflectionSnapshot.current = sourceId ? { sourceId, methods } : null;
    loadedMethodGeneration.current = generation;
    setGrpcMethods(methods);
    setProtoFilePath('');
    setIsReflectionMode(true);

    if (methods && methods.length > 0) {
      toast.success(`Loaded ${methods.length} gRPC methods from reflection`);
    }

    reconcileSelection(methods);
  };

  const handleProtoFileLoad = async (filePath: string) => {
    const generation = ++methodLoadGeneration.current;
    reflectionSnapshot.current = null;
    // Selection is authoritative immediately, even while discovery is pending.
    selectedProtoPathRef.current = filePath;
    loadedProtoImportContext.current = protoImportContext;
    explicitProtoModeRef.current = true;
    setProtoFilePath(filePath);
    setIsReflectionMode(false);
    setGrpcMethods([]);
    setIsLoadingMethods(true);
    const { methods, error } = await protoFileManagement.loadMethodsFromProtoFile(filePath);
    if (generation !== methodLoadGeneration.current) {
      return;
    }
    setIsLoadingMethods(false);

    if (error) {
      console.error('Failed to load gRPC methods:', error);
      toast.error('Failed to load gRPC methods');
      setGrpcMethods([]);
      return;
    }

    loadedMethodGeneration.current = generation;
    setGrpcMethods(methods);

    toast.success(`Loaded ${methods.length} gRPC methods from proto file`);

    reconcileSelection(methods);
  };

  const handleGrpcurl = async (url: any) => {
    if (!url) {
      toast.error('Please enter a valid gRPC server URL');
      return;
    }

    if (!selectedGrpcMethod?.path) {
      toast.error('Please select a gRPC method');
      return;
    }

    try {
      const result = await (dispatch(generateGrpcurlCommand(item, collection.uid)) as unknown as Promise<{ success: boolean; command?: string; error?: string }>);

      if (result.success) {
        setGrpcurlCommand(result.command || '');
        setShowGrpcurlModal(true);
      } else {
        toast.error(result.error || 'Failed to generate grpcurl command');
      }
    } catch (error) {
      console.error('Error generating grpcurl command:', error);
      toast.error('Failed to generate grpcurl command');
    }
  };

  const handleGrpcMethodSelect = (method: any) => {
    const methodType = method.type;
    onMethodSelect({ path: method.path, type: methodType });
    methodDropdownRef.current?.hide();
  };

  const handleCancelConnection = (e: any) => {
    e.stopPropagation();

    cancelGrpcConnection(item.uid)
      .then(() => {
        toast.success('gRPC connection cancelled');
      })
      .catch((err: any) => {
        console.error('Failed to cancel gRPC connection:', err);
        toast.error('Failed to cancel gRPC connection');
      });
  };

  const handleEndConnection = (e: any) => {
    e.stopPropagation();

    endGrpcConnection(item.uid)
      .then(() => {
        toast.success('gRPC stream ended');
      })
      .catch((err: any) => {
        console.error('Failed to end gRPC stream:', err);
        toast.error('Failed to end gRPC stream');
      });
  };

  const handleReflectionModeToggle = (e: React.MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
    ++methodLoadGeneration.current;
    debouncedReflection.cancel();
    explicitProtoModeRef.current = isReflectionMode;
    reflectionSnapshot.current = null;
    setIsLoadingMethods(false);
    setIsReflectionMode(!isReflectionMode);
    if (!isReflectionMode) {
      selectedProtoPathRef.current = '';
      setProtoFilePath('');
      dispatch(updateRequestProtoPath({
        protoPath: '',
        itemUid: item.uid,
        collectionUid: collection.uid
      }));
      handleReflection(url);
    } else {
      setGrpcMethods([]);
      onMethodSelect({ path: '', type: '' });
    }
  };

  const handleReflectionRef = useRef(handleReflection);
  useLayoutEffect(() => { handleReflectionRef.current = handleReflection; });
  const debouncedReflection = useMemo(
    () => debounce((endpoint: string, generation: number) => {
      if (generation === methodLoadGeneration.current && !selectedProtoPathRef.current && !explicitProtoModeRef.current) {
        void handleReflectionRef.current(endpoint);
      }
    }, 1000),
    []
  );

  useEffect(() => {
    if (selectedProtoPathRef.current) {
      handleProtoFileLoad(selectedProtoPathRef.current);
    } else if (url && !explicitProtoModeRef.current) {
      setIsReflectionMode(true);
      handleReflection(url);
    }
    // StrictMode replays setup; invalidate old completions on every cleanup
    // without preventing the next setup from loading the current source.
    return () => {
      ++methodLoadGeneration.current;
      debouncedReflection.cancel();
    };
  }, [debouncedReflection]);

  // Watcher and import configuration updates can replace the effective source.
  // Local selections update the refs first, avoiding a duplicate load.
  // Invalidate synchronously at commit before an older IPC result can apply.
  useLayoutEffect(() => {
    if (storedProtoPath === selectedProtoPathRef.current &&
      (!storedProtoPath || protoImportContext === loadedProtoImportContext.current)) {
      return;
    }
    ++methodLoadGeneration.current;
    debouncedReflection.cancel();
    if (storedProtoPath) {
      void handleProtoFileLoad(storedProtoPath);
    } else {
      selectedProtoPathRef.current = '';
      explicitProtoModeRef.current = false;
      setProtoFilePath('');
      setIsReflectionMode(true);
      void handleReflection(url);
    }
  }, [storedProtoPath, protoImportContext]);

  useLayoutEffect(() => {
    const endpoint = url.trim();
    if (endpoint === reflectionUrlRef.current) {
      return;
    }
    reflectionUrlRef.current = endpoint;
    if (selectedProtoPathRef.current || explicitProtoModeRef.current) {
      return;
    }
    ++methodLoadGeneration.current;
    debouncedReflection.cancel();
    setGrpcMethods([]);
    setIsReflectionMode(true);
    void handleReflection(endpoint);
  }, [url, debouncedReflection]);

  return (
    <StyledWrapper className="flex items-center relative" data-testid="grpc-query-url-container">
      <div className="flex items-center h-full method-selector-container">
        <div className="flex items-center justify-center h-full px-[10px]" data-testid="grpc-method-indicator">
          <span className="text-xs font-medium" style={{ color: theme.request.grpc }}>gRPC</span>
        </div>
      </div>
      <div className="flex items-center w-full min-w-0 input-container h-full relative">
        <SingleLineEditor
          ref={editorRef}
          value={url}
          onSave={onSave}
          theme={storedTheme}
          onChange={onUrlChange}
          onRun={handleRun}
          collection={collection}
          highlightPathParams={true}
          item={item}
        />

        <MethodDropdown
          grpcMethods={grpcMethods}
          selectedGrpcMethod={selectedGrpcMethod}
          onMethodSelect={handleGrpcMethodSelect}
          onMethodDropdownCreate={onMethodDropdownCreate}
        />
        <div className="flex items-center h-full mr-2 gap-3" id="send-request">
          <ProtoFileDropdown
            collection={collection}
            item={item}
            isReflectionMode={isReflectionMode}
            protoFilePath={protoFilePath}
            showProtoDropdown={showProtoDropdown}
            setShowProtoDropdown={setShowProtoDropdown}
            onProtoDropdownCreate={onProtoDropdownCreate}
            onReflectionModeToggle={handleReflectionModeToggle}
            onProtoFileLoad={handleProtoFileLoad}
          />

          <div
            className="infotip"
            onClick={(e) => {
              e.stopPropagation();
              if (isReflectionMode) {
                handleReflection(url, true);
              } else if (protoFilePath) {
                handleProtoFileLoad(protoFilePath);
              } else {
                toast.error('No proto file selected');
              }
            }}
          >
            <IconRefresh
              color={theme.requestTabs.icon.color}
              strokeWidth={1.5}
              size={20}
              className={`${isLoadingMethods ? 'animate-spin' : 'cursor-pointer'}`}
              data-testid="refresh-methods-icon"
            />
            <span className="infotip-text text-xs">
              {isReflectionMode ? 'Refresh server reflection' : 'Refresh proto file methods'}
            </span>
          </div>

          <div
            className="infotip"
            onClick={(e) => {
              e.stopPropagation();
              handleGrpcurl(url);
            }}
          >
            <IconCode
              color={theme.requestTabs.icon.color}
              strokeWidth={1.5}
              size={20}
            />
            <span className="infotip-text text-xs">Generate grpcurl command</span>
          </div>

          <div
            className="infotip"
            data-testid="save-request"
            onClick={(e) => {
              e.stopPropagation();
              if (!item.draft) return;
              onSave();
            }}
          >
            <IconDeviceFloppy
              color={item.draft ? theme.draftColor : theme.requestTabs.icon.color}
              strokeWidth={1.5}
              size={20}
              className={`${item.draft ? 'cursor-pointer' : 'cursor-default'}`}
            />
            <span className="infotip-text text-xs">
              Save <span className="shortcut">({saveShortcut})</span>
            </span>
          </div>

          {isConnectionActive && isStreamingMethod && (
            <div className="connection-controls relative flex items-center h-full gap-3">
              <div className="infotip" onClick={handleCancelConnection} data-testid="grpc-cancel-connection-button">
                <IconX color={theme.requestTabs.icon.color} strokeWidth={1.5} size={20} className="cursor-pointer" />
                <span className="infotip-text text-xs">Cancel</span>
              </div>

              {isClientStreamingMethod && (
                <div onClick={handleEndConnection} data-testid="grpc-end-connection-button">
                  <IconCheck
                    color={theme.colors.text.green}
                    strokeWidth={2}
                    size={20}
                    className="cursor-pointer"
                  />
                </div>
              )}
            </div>
          )}

          {(!isConnectionActive || !isStreamingMethod) && (
            <div
              className="cursor-pointer"
              data-testid="grpc-send-request-button"
              onClick={(e) => {
                e.stopPropagation();
                handleRun(e);
              }}
            >
              <IconArrowRight color={theme.requestTabPanel.url.icon} strokeWidth={1.5} size={20} />
            </div>
          )}
        </div>
      </div>
      {isConnectionActive && isStreamingMethod && (
        <div className="connection-status-strip"></div>
      )}

      {showGrpcurlModal && (
        <GrpcurlModal
          isOpen={showGrpcurlModal}
          onClose={() => setShowGrpcurlModal(false)}
          command={grpcurlCommand}
        />
      )}
    </StyledWrapper>
  );
};

export default GrpcQueryUrl;
