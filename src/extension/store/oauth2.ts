import * as vscode from 'vscode';
import { uuid, safeStringifyJSON, safeParseJSON } from '../utils/common';
import { encryptStringSafe, decryptStringSafe } from '../utils/encryption';

interface Credential {
  url: string;
  data: string;
  credentialsId: string;
}

interface OAuth2DataForCollection {
  collectionUid: string;
  sessionId?: string;
  credentials?: Credential[];
}

let extensionContext: vscode.ExtensionContext | null = null;
const STORAGE_KEY = 'oauth2.collections';
type StorageState = { context: vscode.ExtensionContext; snapshot?: OAuth2DataForCollection[]; tail?: Promise<void> };
let storage: StorageState | undefined;
const readSnapshot = (state: StorageState): OAuth2DataForCollection[] => {
  if (!state.snapshot) {
    const data = state.context.globalState.get<OAuth2DataForCollection[]>(STORAGE_KEY, []);
    state.snapshot = Array.isArray(data) ? data : [];
  }
  return state.snapshot;
};
// Memento persists the entire value, not individual credentials. Serialize
// mutations and build each write from the last acknowledged snapshot.
const mutate = (state: StorageState, change: (current: OAuth2DataForCollection[]) => OAuth2DataForCollection[]): Promise<boolean> => {
  const run = async () => {
    try {
      const next = change(readSnapshot(state));
      await state.context.globalState.update(STORAGE_KEY, next);
      state.snapshot = next;
      return true;
    } catch {
      return false;
    }
  };
  const operation = state.tail ? state.tail.then(run) : run();
  const tail = operation.then(() => {});
  state.tail = tail;
  void tail.then(() => { if (state.tail === tail) state.tail = undefined; });
  return operation;
};

export function setExtensionContext(context: vscode.ExtensionContext | null): void {
  extensionContext = context;
  storage = context ? { context } : undefined;
}

class Oauth2Store {
  getAllOauth2Data(): OAuth2DataForCollection[] {
    return storage ? readSnapshot(storage) : [];
  }

  getOauth2DataOfCollection({ collectionUid }: { collectionUid: string; url?: string }): OAuth2DataForCollection {
    const oauth2Data = this.getAllOauth2Data();
    return oauth2Data.find((d) => d?.collectionUid === collectionUid) ?? { collectionUid };
  }

  updateOauth2DataOfCollection({ collectionUid, data }: { collectionUid: string; url?: string; data: OAuth2DataForCollection }): void {
    if (!storage) return;
    void mutate(storage, (collections) => [...collections.filter((d) => d.collectionUid !== collectionUid), { ...data }]);
  }

  createNewOauth2SessionIdForCollection({ collectionUid, url }: { collectionUid: string; url?: string }): OAuth2DataForCollection {
    const oauth2DataForCollection = this.getOauth2DataOfCollection({ collectionUid, url });
    const newSessionId = uuid();
    const newOauth2DataForCollection: OAuth2DataForCollection = {
      ...oauth2DataForCollection,
      sessionId: newSessionId
    };
    this.updateOauth2DataOfCollection({ collectionUid, data: newOauth2DataForCollection });
    return newOauth2DataForCollection;
  }

  getSessionIdOfCollection({ collectionUid, url }: { collectionUid: string; url?: string }): string | undefined {
    try {
      const oauth2DataForCollection = this.getOauth2DataOfCollection({ collectionUid, url });

      if (oauth2DataForCollection?.sessionId && typeof oauth2DataForCollection.sessionId === 'string') {
        return oauth2DataForCollection.sessionId;
      }

      const newOauth2DataForCollection = this.createNewOauth2SessionIdForCollection({ collectionUid, url });
      return newOauth2DataForCollection?.sessionId;
    } catch (err) {
      console.error('error retrieving session id from cache', err);
      return undefined;
    }
  }

  clearSessionIdOfCollection({ collectionUid, url }: { collectionUid: string; url?: string }): void {
    try {
      if (!storage) return;
      void mutate(storage, (collections) => [...collections.filter((d) => d.collectionUid !== collectionUid), { collectionUid }]);
    } catch (err) {
      console.error('error while clearing the oauth2 session cache', err);
    }
  }

  getCredentialsForCollection({ collectionUid, url, credentialsId }: { collectionUid: string; url: string; credentialsId: string }): unknown | null {
    try {
      const oauth2DataForCollection = this.getOauth2DataOfCollection({ collectionUid, url });
      const credentials = oauth2DataForCollection?.credentials?.find((c) => c?.url === url && c?.credentialsId === credentialsId);
      if (!credentials?.data) return null;
      const decryptionResult = decryptStringSafe(credentials?.data);
      const decryptedCredentialsData = safeParseJSON(decryptionResult.value);
      return decryptedCredentialsData;
    } catch (err) {
      console.error('error retrieving oauth2 credentials from cache', err);
      return null;
    }
  }

  updateCredentialsForCollection({ collectionUid, url, credentialsId, credentials = {} }: {
    collectionUid: string;
    url: string;
    credentialsId: string;
    credentials?: Record<string, unknown>;
  }): (OAuth2DataForCollection & { persistence?: Promise<boolean> }) | undefined {
    if (!storage) return undefined;
    try {
      const serialized = safeStringifyJSON(credentials);
      if (!serialized) {
        return undefined;
      }
      const encryptionResult = encryptStringSafe(serialized);
      if (!encryptionResult.success || !encryptionResult.value) {
        return undefined;
      }
      const entry = { url, data: encryptionResult.value, credentialsId };
      const persistence = mutate(storage, (collections) => {
        const current = collections.find((item) => item.collectionUid === collectionUid) ?? { collectionUid };
        const credentials = (current.credentials ?? []).filter((c) => c.url !== url || c.credentialsId !== credentialsId);
        return [...collections.filter((item) => item.collectionUid !== collectionUid),
          { ...current, credentials: [...credentials, entry] }];
      });
      return { collectionUid, persistence };
    } catch (err) {
      console.error('error updating oauth2 credentials from cache', err);
      return undefined;
    }
  }

  // Memento can update its readable cache before the persistence promise
  // settles. A failed read must never be interpreted as an empty cache.
  credentialUrls(collectionUid: string, credentialsId: string): Set<string> | undefined {
    try {
      const collections = extensionContext?.globalState.get<OAuth2DataForCollection[]>('oauth2.collections', []);
      if (!Array.isArray(collections)) {
        return undefined;
      }
      const entries = collections.find((entry) => entry.collectionUid === collectionUid)?.credentials ?? [];

      return new Set(entries.filter((entry) => entry.credentialsId === credentialsId).map((entry) => entry.url));
    } catch {
      return undefined;
    }
  }

  /** Without a url, clears every entry for the credentialsId (bru.resetOauth2Credential). */
  async clearCredentialsForCollection({ collectionUid, url, credentialsId }: {
    collectionUid: string;
    url?: string;
    credentialsId: string;
  }): Promise<OAuth2DataForCollection | undefined> {
    const state = storage;
    if (!state) return undefined;
    try {
      const remove = (collections: OAuth2DataForCollection[]): OAuth2DataForCollection[] => {
        const current = collections.find((entry) => entry.collectionUid === collectionUid);
        const cleared = { ...current, collectionUid, credentials: current?.credentials?.filter((entry) =>
          entry.credentialsId !== credentialsId || (url !== undefined && entry.url !== url)) };
        return [...collections.filter((entry) => entry.collectionUid !== collectionUid), cleared];
      };
      const success = await mutate(state, remove);
      return success ? { collectionUid } : undefined;
    } catch (err) {
      console.error('error clearing oauth2 credentials from cache', err);
      return undefined;
    }
  }
}

export default Oauth2Store;
export { Oauth2Store };
