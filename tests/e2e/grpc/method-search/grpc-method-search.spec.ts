import { test, expect } from '../../utils/fixtures';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  openBrunoSidebar,
  createCollection,
  removeCollection,
  createGrpcRequestWithProto,
  createRequestByType,
  openGrpcRequest,
  setGrpcRequestUrl,
  readGrpcRequestUrl,
  closeRequestEditorDiscardingChanges,
  deleteRequest
} from '../../utils/page/actions';
import { buildCommonLocators } from '../../utils/page/locators';

test.describe('gRPC method search', () => {
  test('gRPC method picker filters, preserves explicit source and rejects stale discovery', async ({ page, tmpDir }) => {
    let collectionName = 'gRPC Proto Method Search';
    const sidebar = await openBrunoSidebar(page);
    await createCollection(sidebar, collectionName, tmpDir);
    const closeAndDelete = async (name: string) => {
      const tab = buildCommonLocators(page).workbench.editorTab(name);
      await expect(tab).toHaveCount(1);
      await closeRequestEditorDiscardingChanges(page, name);
      await expect(tab).toHaveCount(0);
      await deleteRequest(sidebar, collectionName, name);
    };

    await test.step("Verify filter methods and preserve local proto when the URL is cleared", async () => {
      // Verify filter methods and preserve local proto when the URL is cleared.
      const editor = await createGrpcRequestWithProto(page, sidebar, collectionName, {
        name: 'MethodSearch',
        protoFixture: 'streaming.proto',
        targetDir: tmpDir
      });
      const grpc = buildCommonLocators(editor).grpc;

      const searchInput = grpc.methodsSearchInput();

      await test.step("Verify opening the dropdown lists every method and focuses search", async () => {
        // Verify opening the dropdown lists every method and focuses search.
        await grpc.methodDropdownTrigger().click();
        await expect(grpc.methodsList()).toBeVisible();
        await expect(grpc.methodItems()).toHaveCount(4);
        await expect(searchInput).toBeFocused();
      });

      await test.step("Verify typing filters the list without closing the dropdown", async () => {
        // Verify typing filters the list without closing the dropdown.
        await searchInput.pressSequentially('Sub', { delay: 50 });
        await expect(grpc.methodsList()).toBeVisible();
        await expect(searchInput).toHaveValue('Sub');
        await expect(grpc.methodItems()).toHaveCount(1);
        await expect(grpc.methodItem('Subscribe')).toBeVisible();
      });

      await test.step("Verify clearing the search restores every method", async () => {
        // Verify clearing the search restores every method.
        await searchInput.fill('');
        await expect(grpc.methodsList()).toBeVisible();
        await expect(grpc.methodItems()).toHaveCount(4);
      });

      await test.step("Verify a search with no matches shows the empty state", async () => {
        // Verify a search with no matches shows the empty state.
        await searchInput.pressSequentially('zzz', { delay: 50 });
        await expect(grpc.methodsList()).toBeVisible();
        await expect(grpc.methodItems()).toHaveCount(0);
        await expect(grpc.methodsEmptyState()).toBeVisible();
      });

      await test.step("Verify selecting a filtered method sets it on the request", async () => {
        // Verify selecting a filtered method sets it on the request.
        await searchInput.fill('');
        await searchInput.pressSequentially('Chat', { delay: 50 });
        await grpc.methodItem('Chat').click();
        await expect(grpc.selectedMethodName()).toContainText('Chat');
      });
      await setGrpcRequestUrl(page, editor, '');
      await expect.poll(() => readGrpcRequestUrl(editor)).toBe('');
      await expect(grpc.methodDropdownTrigger()).toBeVisible();
      await grpc.methodDropdownTrigger().click();
      await expect(grpc.methodItems()).toHaveCount(4);
      await test.step("Verify adding an enabled import path reloads the mounted proto picker", async () => {
        // Verify adding an enabled import path reloads the mounted proto picker.
        const importDir = path.join(tmpDir, 'picker-imports');
        await mkdir(importDir, { recursive: true });
        await editor.evaluate((directory) => {
          const w = window as any;
          const invoke = w.ipcRenderer.invoke.bind(w.ipcRenderer);
          w.ipcRenderer.invoke = (channel: string, ...args: any[]) => {
            if (channel === 'renderer:browse-directory') {
              return Promise.resolve(directory);
            }
            if (channel === 'grpc:load-methods-proto' &&
              args[0]?.includeDirs?.some((entry: string) => entry.endsWith('picker-imports'))) {
              return Promise.resolve({ success: true, methods: [{ path: '/review.Import/Reloaded', type: 'unary' }] });
            }

            return invoke(channel, ...args);
          };
        }, importDir);
        await grpc.methodDropdownTrigger().click();
        await grpc.protoDropdownIcon().click();
        const importsTab = grpc.importPathsTab();
        await importsTab.click();
        await grpc.browseImportPathButton().click();
        await expect(importsTab).toContainText('1');
        if (await importsTab.isVisible()) {
          await grpc.protoDropdownIcon().click();
        }
        await expect(grpc.methodDropdownTrigger()).toBeVisible();
        await grpc.methodDropdownTrigger().click();
        await expect(grpc.methodItem('Reloaded')).toBeVisible();
        await expect(grpc.methodItems()).toHaveCount(1);
      });
      // Cleanup: this collection is disposable because the import test persists config.
      await closeAndDelete('MethodSearch');
      await removeCollection(sidebar, collectionName);
      await rm(path.join(tmpDir, 'picker-imports'), { recursive: true, force: true });
    });

    collectionName = 'gRPC Reflection Method Search';
    await createCollection(sidebar, collectionName, tmpDir);
    await test.step("Verify clearing a reflection URL rejects delayed discovery", async () => {
      // Verify clearing a reflection URL rejects delayed discovery.
      await createRequestByType(sidebar, collectionName, {
        name: 'ReflectionUrl', type: 'gRPC', url: ''
      });
      const editor = await openGrpcRequest(page, sidebar, collectionName, 'ReflectionUrl');
      const grpc = buildCommonLocators(editor).grpc;
      // Install the stub before entering any nonempty endpoint.
      await editor.evaluate(() => {
        const w = window as any;
        const invoke = w.ipcRenderer.invoke.bind(w.ipcRenderer);
        w.ipcRenderer.invoke = (channel: string, ...args: any[]) => {
          if (channel !== 'grpc:load-methods-reflection') {
            return invoke(channel, ...args);
          }
          const endpoint = args[0]?.request?.request?.url;
          const result = { methods: [{ path: '/review.Echo/Run', type: 'unary' }], sourceId: 'source-two', error: null };
          if (endpoint === 'grpc://127.0.0.1:2') {
            if (w.__failedRefreshSource) {
              const sourceId = w.__failedRefreshSource;

              return new Promise(resolve => {
                w.__releaseFailedRefresh = () => resolve({ success: false, methods: [], sourceId, error: 'offline' });
              });
            }

            return Promise.resolve(result);
          }
          if (endpoint === 'grpc://127.0.0.1:3') {
            return new Promise(resolve => {
              w.__releaseReflection = () => resolve({
                ...result,
                get methods() {
                  // The hook reads the response; the obsolete picker must not consume its list.
                  w.__obsoleteResponseRead = true;

                  return new Proxy(result.methods, {
                    get(target, property, receiver) {
                      w.__obsoleteMethodsRead = true;

                      return Reflect.get(target, property, receiver);
                    }
                  });
                }
              });
            });
          }
          if (endpoint === 'grpc://127.0.0.1:4') {
            return new Promise(resolve => { w.__releaseNewReflection = () => resolve({
              methods: [{ path: '/review.Echo/NewRun', type: 'unary' }], error: null
            }); });
          }

          return Promise.resolve({ methods: [], error: null });
        };
      });
      const clearUrl = async () => {
        await setGrpcRequestUrl(page, editor, '');
        await expect.poll(() => readGrpcRequestUrl(editor)).toBe('');
      };
      const replaceUrl = async (endpoint: string) => {
        await setGrpcRequestUrl(page, editor, endpoint);
        await expect.poll(() => readGrpcRequestUrl(editor)).toBe(endpoint);
      };
      await replaceUrl('grpc://127.0.0.1:2');
      await expect(grpc.methodDropdownTrigger()).toBeVisible();
      const refresh = grpc.refreshMethodsIcon();
      const failRefresh = async (sourceId: string) => {
        await editor.evaluate((id) => {
          const w = window as any;
          w.__failedRefreshSource = id;
          w.__releaseFailedRefresh = undefined;
        }, sourceId);
        await refresh.click();
        await expect(refresh).toContainClass('animate-spin');
        await expect.poll(() => editor.evaluate(() => typeof (window as any).__releaseFailedRefresh)).toBe('function');
        await editor.evaluate(() => (window as any).__releaseFailedRefresh());
        await expect(refresh).not.toContainClass('animate-spin');
      };
      await failRefresh('source-two');
      await expect(grpc.methodDropdownTrigger()).toBeVisible();
      await failRefresh('different-source');
      await expect(grpc.methodDropdownTrigger()).toHaveCount(0);
      await clearUrl();
      await expect(grpc.methodDropdownTrigger()).toHaveCount(0);

      await replaceUrl('grpc://127.0.0.1:3');
      await expect.poll(() => editor.evaluate(() => typeof (window as any).__releaseReflection)).toBe('function');
      await expect(refresh).toContainClass('animate-spin');
      await clearUrl();
      await expect(refresh).not.toContainClass('animate-spin');
      await expect(grpc.methodDropdownTrigger()).toHaveCount(0);
      await replaceUrl('grpc://127.0.0.1:4');
      await expect.poll(() => editor.evaluate(() => typeof (window as any).__releaseNewReflection)).toBe('function');
      await expect(refresh).toContainClass('animate-spin');
      // The obsolete completion must neither populate methods nor settle the new load.
      await editor.evaluate(() => (window as any).__releaseReflection());
      await expect.poll(() => editor.evaluate(() => (window as any).__obsoleteResponseRead)).toBe(true);
      expect(await editor.evaluate(() => Boolean((window as any).__obsoleteMethodsRead))).toBe(false);
      await expect(refresh).toContainClass('animate-spin');
      await expect(grpc.methodDropdownTrigger()).toHaveCount(0);
      await editor.evaluate(() => (window as any).__releaseNewReflection());
      await expect(refresh).not.toContainClass('animate-spin');
      await grpc.methodDropdownTrigger().click();
      await expect(grpc.methodItem('NewRun')).toBeVisible();
      await expect(grpc.methodItems()).toHaveCount(1);
      expect(await editor.evaluate(() => Boolean((window as any).__obsoleteMethodsRead))).toBe(false);
      await closeAndDelete('ReflectionUrl');
    });

    await test.step("Verify replacement endpoint preserves explicit empty proto mode", async () => {
      // Verify replacement endpoint preserves explicit empty proto mode.
      await createRequestByType(sidebar, collectionName, {
        name: 'EmptyProtoMode', type: 'gRPC', url: ''
      });
      const editor = await openGrpcRequest(page, sidebar, collectionName, 'EmptyProtoMode');
      const grpc = buildCommonLocators(editor).grpc;
      await editor.evaluate(() => {
        const w = window as any;
        const invoke = w.ipcRenderer.invoke.bind(w.ipcRenderer);
        w.__replacementReflectionCalls = 0;
        w.ipcRenderer.invoke = (channel: string, ...args: any[]) => {
          if (channel === 'grpc:load-methods-reflection') {
            if (args[0]?.request?.request?.url === 'grpc://127.0.0.1:2') {
              w.__replacementReflectionCalls++;
            }

            return Promise.resolve({ methods: [], error: null });
          }

          return invoke(channel, ...args);
        };
      });
      await setGrpcRequestUrl(page, editor, 'grpc://127.0.0.1:1');
      await expect(grpc.protoDropdownIcon()).toContainText('Using Reflection');
      await grpc.protoDropdownIcon().click();
      await grpc.modeToggleLabel().click();
      await expect(grpc.browseButton()).toBeVisible();
      // The last step uses Playwright's controlled clock instead of a wall-clock sleep.
      await page.clock.install();
      await setGrpcRequestUrl(page, editor, '');
      await expect.poll(() => readGrpcRequestUrl(editor)).toBe('');
      await expect(grpc.protoDropdownIcon()).toContainText('Select Proto File');
      await setGrpcRequestUrl(page, editor, 'grpc://127.0.0.1:2');
      await expect.poll(() => readGrpcRequestUrl(editor)).toBe('grpc://127.0.0.1:2');
      await page.clock.runFor(1100);
      expect(await editor.evaluate(() => (window as any).__replacementReflectionCalls)).toBe(0);
      await expect(grpc.protoDropdownIcon()).toContainText('Select Proto File');
      await closeAndDelete('EmptyProtoMode');
    });
    // Cleanup: the reflection collection is no longer needed.
    await removeCollection(sidebar, collectionName);
  });
});
