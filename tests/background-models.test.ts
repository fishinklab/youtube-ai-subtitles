import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS, FLASH_MODEL, NEON_MODEL, loadAvailableModels } from '../src/shared/settings';
import type { BackgroundRequest } from '../src/shared/types';

type Listener = Parameters<typeof chrome.runtime.onMessage.addListener>[0];

const firstPage = () => Response.json({
  models: [{ name: `models/${NEON_MODEL}`, supportedGenerationMethods: ['generateContent'] }],
});

async function backgroundFixture() {
  const settings = { ...DEFAULT_SETTINGS, styleVersion: 2, apiKey: 'test-key', customModel: 'gemini-custom' };
  const set = vi.fn(async (updates: Record<string, unknown>) => { Object.assign(settings, updates); });
  const addListener = vi.fn<(listener: Listener) => void>();
  vi.stubGlobal('chrome', {
    runtime: { getManifest: () => ({ update_url: 'store' }), id: 'extension-test', onMessage: { addListener } },
    storage: { local: { get: async () => ({ ...settings }), set } },
  });
  vi.resetModules();
  await import('../src/background/index');
  const listener = addListener.mock.calls[0][0];
  const test = () => new Promise<unknown>((resolve) => {
    listener({ type: 'TEST_GEMINI_CONNECTION' } satisfies BackgroundRequest, { id: 'extension-test' }, resolve);
  });
  return { settings, set, test };
}

afterEach(() => vi.unstubAllGlobals());

describe('后台连接测试的模型保存', () => {
  it('回退探活成功后保存实际模型，并清空旧的自定义覆盖', async () => {
    const { test, set } = await backgroundFixture();
    vi.stubGlobal('fetch', vi.fn<typeof fetch>()
      .mockResolvedValueOnce(firstPage())
      .mockResolvedValueOnce(new Response(null)));
    await expect(test()).resolves.toMatchObject({ ok: true, model: NEON_MODEL, fallbackFrom: 'gemini-custom' });
    expect(set).toHaveBeenNthCalledWith(1, { model: NEON_MODEL, customModel: '' });
    expect(set).toHaveBeenNthCalledWith(2, {
      availableModels: { fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/u), models: [{ id: NEON_MODEL, displayName: NEON_MODEL }] },
    });
    await expect(loadAvailableModels(' test-key ')).resolves.toEqual([{ id: NEON_MODEL, displayName: NEON_MODEL }]);
    await expect(loadAvailableModels('other-key')).resolves.toEqual([]);
  });

  it('探活失败时保留原设置', async () => {
    const { test, set } = await backgroundFixture();
    vi.stubGlobal('fetch', vi.fn<typeof fetch>()
      .mockResolvedValueOnce(firstPage())
      .mockResolvedValueOnce(new Response(null, { status: 404 })));
    await expect(test()).resolves.toMatchObject({ ok: false, message: expect.stringContaining(`模型: ${NEON_MODEL}，HTTP 404`) });
    expect(set).not.toHaveBeenCalled();
  });

  it('异步探活时更换模型，不覆盖新选择', async () => {
    const { settings, test, set } = await backgroundFixture();
    vi.stubGlobal('fetch', vi.fn<typeof fetch>()
      .mockResolvedValueOnce(firstPage())
      .mockImplementationOnce(async () => {
        settings.model = FLASH_MODEL;
        settings.customModel = '';
        return new Response(null);
      }));
    await expect(test()).resolves.toMatchObject({ ok: true, model: NEON_MODEL });
    expect(set).toHaveBeenCalledExactlyOnceWith({ availableModels: expect.any(Object) });
    expect(settings.model).toBe(FLASH_MODEL);
  });

  it('异步探活时更换 Key，不保存旧模型列表', async () => {
    const { settings, test, set } = await backgroundFixture();
    vi.stubGlobal('fetch', vi.fn<typeof fetch>()
      .mockResolvedValueOnce(firstPage())
      .mockImplementationOnce(async () => {
        settings.apiKey = 'another-key';
        return new Response(null);
      }));
    await expect(test()).resolves.toMatchObject({ ok: true, model: NEON_MODEL });
    expect(set).not.toHaveBeenCalled();
  });
});
