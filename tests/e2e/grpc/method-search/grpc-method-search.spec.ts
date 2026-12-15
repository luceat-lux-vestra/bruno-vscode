import { test, expect } from '../../utils/fixtures';
import {
  openBrunoSidebar,
  createCollection,
  createGrpcRequestWithProto,
  createRequestByType,
  openGrpcRequest,
  setCodeMirrorValue
} from '../../utils/page/actions';
import { buildCommonLocators } from '../../utils/page/locators';

test.describe('gRPC method search', () => {
  test('the dropdown stays open and filters while typing in the search input', async ({ page, tmpDir }) => {
    const collectionName = 'gRPC Method Search';
    const sidebar = await openBrunoSidebar(page);
    await createCollection(sidebar, collectionName, tmpDir);

    const editor = await createGrpcRequestWithProto(page, sidebar, collectionName, {
      name: 'MethodSearch',
      protoFixture: 'streaming.proto',
      targetDir: tmpDir
    });
    const grpc = buildCommonLocators(editor).grpc;

    const searchInput = grpc.methodsSearchInput();

    await test.step('opening the dropdown lists every method and focuses search', async () => {
      await grpc.methodDropdownTrigger().click();
      await expect(grpc.methodsList()).toBeVisible();
      await expect(grpc.methodItems()).toHaveCount(4);
      await expect(searchInput).toBeFocused();
    });

    await test.step('typing filters the list without closing the dropdown', async () => {
      await searchInput.pressSequentially('Sub', { delay: 50 });
      await expect(grpc.methodsList()).toBeVisible();
      await expect(searchInput).toHaveValue('Sub');
      await expect(grpc.methodItems()).toHaveCount(1);
      await expect(grpc.methodItem('Subscribe')).toBeVisible();
    });

    await test.step('clearing the search restores every method', async () => {
      await searchInput.fill('');
      await expect(grpc.methodsList()).toBeVisible();
      await expect(grpc.methodItems()).toHaveCount(4);
    });

    await test.step('a search with no matches shows the empty state', async () => {
      await searchInput.pressSequentially('zzz', { delay: 50 });
      await expect(grpc.methodsList()).toBeVisible();
      await expect(grpc.methodItems()).toHaveCount(0);
      await expect(grpc.methodsEmptyState()).toBeVisible();
    });

    await test.step('selecting a filtered method sets it on the request', async () => {
      await searchInput.fill('');
      await searchInput.pressSequentially('Chat', { delay: 50 });
      await grpc.methodItem('Chat').click();
      await expect(grpc.selectedMethodName()).toContainText('Chat');
    });
  });

  test('clearing a reflection URL hides methods and rejects a delayed discovery result', async ({ page, tmpDir }) => {
    const collectionName = 'gRPC Reflection URL';
    const sidebar = await openBrunoSidebar(page);
    await createCollection(sidebar, collectionName, tmpDir);
    await createRequestByType(sidebar, collectionName, {
      name: 'ReflectionUrl', type: 'gRPC', url: 'grpc://localhost:1'
    });
    const editor = await openGrpcRequest(page, sidebar, collectionName, 'ReflectionUrl');
    const grpc = buildCommonLocators(editor).grpc;
    const cm = grpc.queryUrlContainer().locator('.CodeMirror');
    // Match endpoints instead of counting IPC calls: the mount discovery
    // for localhost:1 may overlap installation of the stub.
    await editor.evaluate(() => {
      const w = window as any;
      const invoke = w.ipcRenderer.invoke.bind(w.ipcRenderer);
      w.ipcRenderer.invoke = (channel: string, ...args: any[]) => {
        if (channel !== 'grpc:load-methods-reflection') return invoke(channel, ...args);
        const endpoint = args[0]?.request?.request?.url;
        const result = { methods: [{ path: '/review.Echo/Run', type: 'unary' }], error: null };
        if (endpoint === 'grpc://localhost:2') return Promise.resolve(result);
        if (endpoint === 'grpc://localhost:3') {
          return new Promise(resolve => { w.__releaseReflection = () => resolve(result); });
        }
        return Promise.resolve({ methods: [], error: null });
      };
    });
    const clearUrl = async () => {
      await expect(cm).toBeVisible();
      // Focus the editor for keyboard input without testing toast hit-testing.
      await cm.evaluate((node) => (node as any).CodeMirror.focus());
      await page.keyboard.press(`${process.platform === 'darwin' ? 'Meta' : 'Control'}+a`);
      await page.keyboard.press('Backspace');
    };
    const replaceUrl = async (endpoint: string) => {
      await clearUrl();
      await page.keyboard.insertText(endpoint);
      await page.keyboard.press('Tab');
    };
    await replaceUrl('grpc://localhost:2');
    await expect(grpc.methodDropdownTrigger()).toBeVisible();
    await clearUrl();
    await expect(grpc.methodDropdownTrigger()).toHaveCount(0);

    await replaceUrl('grpc://localhost:3');
    await expect.poll(() => editor.evaluate(() => typeof (window as any).__releaseReflection)).toBe('function');
    await clearUrl();
    await editor.evaluate(async () => {
      (window as any).__releaseReflection();
      // Let the IPC/thunk/hook promise chain and React render settle.
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    });
    await expect(grpc.methodDropdownTrigger()).toHaveCount(0);
  });

  test('clearing the URL preserves methods from a selected local proto', async ({ page, tmpDir }) => {
    const collectionName = 'gRPC Local Proto URL';
    const sidebar = await openBrunoSidebar(page);
    await createCollection(sidebar, collectionName, tmpDir);
    const editor = await createGrpcRequestWithProto(page, sidebar, collectionName, {
      name: 'LocalProtoUrl', protoFixture: 'streaming.proto', targetDir: tmpDir
    });
    const grpc = buildCommonLocators(editor).grpc;
    await grpc.queryUrlContainer().locator('.CodeMirror').click();
    await page.keyboard.press(`${process.platform === 'darwin' ? 'Meta' : 'Control'}+a`);
    await page.keyboard.press('Backspace');
    await expect(grpc.methodDropdownTrigger()).toBeVisible();
    await grpc.methodDropdownTrigger().click();
    await expect(grpc.methodItems()).toHaveCount(4);
  });
  test('clearing and replacing an endpoint preserves Proto File mode before choosing a file', async ({ page, tmpDir }) => {
    const collectionName = 'gRPC Empty Proto Mode';
    const sidebar = await openBrunoSidebar(page);
    await createCollection(sidebar, collectionName, tmpDir);
    await createRequestByType(sidebar, collectionName, {
      name: 'EmptyProtoMode', type: 'gRPC', url: 'grpc://localhost:1'
    });
    const editor = await openGrpcRequest(page, sidebar, collectionName, 'EmptyProtoMode');
    const grpc = buildCommonLocators(editor).grpc;
    await expect(grpc.protoDropdownIcon()).toContainText('Using Reflection');
    await grpc.protoDropdownIcon().click();
    await grpc.modeToggleLabel().click();
    await expect(grpc.browseButton()).toBeVisible();
    await editor.evaluate(() => {
      const w = window as any;
      const invoke = w.ipcRenderer.invoke.bind(w.ipcRenderer);
      w.__replacementReflectionCalls = 0;
      w.ipcRenderer.invoke = (channel: string, ...args: any[]) => {
        if (channel === 'grpc:load-methods-reflection' && args[0]?.request?.request?.url === 'grpc://localhost:2') {
          w.__replacementReflectionCalls++;
          return Promise.resolve({ methods: [], error: null });
        }
        return invoke(channel, ...args);
      };
    });
    const cm = grpc.queryUrlContainer().locator('.CodeMirror');
    await cm.click();
    await page.keyboard.press(`${process.platform === 'darwin' ? 'Meta' : 'Control'}+a`);
    await page.keyboard.press('Backspace');
    await expect(grpc.protoDropdownIcon()).toContainText('Select Proto File');
    await setCodeMirrorValue(page, cm, 'grpc://localhost:2');
    await expect(grpc.protoDropdownIcon()).toContainText('Select Proto File');
    // Observe beyond the one-second reflection debounce before checking the negative case.
    await editor.evaluate(() => new Promise<void>(resolve => setTimeout(resolve, 1200)));
    expect(await editor.evaluate(() => (window as any).__replacementReflectionCalls)).toBe(0);
    await expect(grpc.protoDropdownIcon()).toContainText('Select Proto File');
  });
});
