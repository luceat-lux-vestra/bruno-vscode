import { useState, useRef } from 'react';
import { loadGrpcMethodsFromReflection } from 'providers/ReduxStore/slices/collections/actions';
import { useAppDispatch } from 'providers/ReduxStore/hooks';
import type { AppItem, UID } from '@bruno-types';

interface GrpcMethod {
  [key: string]: unknown;
}

interface LoadMethodsResult {
  methods: GrpcMethod[];
  error: Error | null | unknown;
}

interface UseReflectionManagementReturn {
  isLoadingMethods: boolean;
  loadMethodsFromReflection: (url: string, isManualRefresh?: boolean) => Promise<LoadMethodsResult>;
}

/**
 * Custom hook for managing reflection data and server discovery
 */
export default function useReflectionManagement(item: AppItem, collectionUid: UID): UseReflectionManagementReturn {
  const dispatch = useAppDispatch();

  const [isLoadingMethods, setIsLoadingMethods] = useState(false);
  const loadGeneration = useRef(0);

  const loadMethodsFromReflection = async (url: string, isManualRefresh = false): Promise<LoadMethodsResult> => {
    if (!url) {
      return { methods: [], error: new Error('No URL provided') };
    }

    const generation = ++loadGeneration.current;
    setIsLoadingMethods(true);
    try {
      const result = await dispatch(loadGrpcMethodsFromReflection(item, collectionUid, url, isManualRefresh)) as unknown as { methods?: GrpcMethod[]; error?: Error | null };
      const methods = result?.methods || [];
      const error = result?.error || null;

      if (error) {
        console.error('Error loading gRPC methods:', error);
        // Failed refresh may include descriptors for the exact host-resolved source.
        return { methods, error };
      }

      return { methods, error: null };
    } catch (error) {
      console.error('Error loading gRPC methods:', error);
      return { methods: [], error };
    } finally {
      if (generation === loadGeneration.current) {
        setIsLoadingMethods(false);
      }
    }
  };

  return {
    isLoadingMethods,
    loadMethodsFromReflection
  };
}
