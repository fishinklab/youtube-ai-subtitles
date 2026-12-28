import { describe, expect, it, vi } from 'vitest';
import { FLASH_MODEL, NEON_MODEL, loadSettings, saveSettings, resolveGeminiModel } from '../src/shared/settings';

describe('本地模型配置迁移', () => {
  it.each([
    [' gemini-2.5-flash ', FLASH_MODEL],
    ['gemini-2.5-pro', NEON_MODEL],
  ])('从存储读取时将 %s 迁移为 %s', async (model, expected) => {
    const storage = {
      get: vi.fn().mockResolvedValue({ model, mode: 'chinese' }),
      set: vi.fn(),
    };
    const settings = await loadSettings(storage);
    expect(settings).toMatchObject({ model: expected, mode: 'chinese' });
    expect(resolveGeminiModel(settings)).toBe(expected);
  });

  it('保留自定义模型覆盖和其他设置', async () => {
    const storage = {
      get: vi.fn().mockResolvedValue({ model: 'gemini-2.5-pro', customModel: 'gemini-custom', chineseFirst: false }),
      set: vi.fn(),
    };
    const settings = await loadSettings(storage);
    expect(settings).toMatchObject({ model: NEON_MODEL, customModel: 'gemini-custom', chineseFirst: false });
    expect(resolveGeminiModel(settings)).toBe('gemini-custom');
  });
});

describe('字幕配置升级', () => {
  it.each([[14, 0.75], [19, 1], [22, 1.15], [28, 1.45]])('旧字号 %d 迁移为 %s，旧默认底色仅重置一次', async (fontSize, fontScale) => {
    const data = { fontSize, backgroundOpacity: 0.8, mode: 'english' };
    const storage = {
      get: vi.fn(async (defaults) => ({ ...defaults, ...data })),
      set: vi.fn(async (patch) => { Object.assign(data, patch); }),
    };
    expect(await loadSettings(storage)).toMatchObject({ fontScale, backgroundOpacity: 0, mode: 'english' });
    expect(storage.set).toHaveBeenCalledWith({ styleVersion: 2, fontScale, backgroundOpacity: 0 });
    data.backgroundOpacity = 0.8;
    expect(await loadSettings(storage)).toMatchObject({ fontScale, backgroundOpacity: 0.8 });
    expect(storage.set).toHaveBeenCalledTimes(1);
  });

  it('保留已有倍率和自定义底色', async () => {
    const storage = { get: vi.fn().mockResolvedValue({ fontSize: 14, fontScale: 1.2, backgroundOpacity: 0.45 }), set: vi.fn() };
    expect(await loadSettings(storage)).toMatchObject({ fontScale: 1.2, backgroundOpacity: 0.45 });
  });
});

it('旧配置默认不偏移，拖动与复原持久化，异常存储值安全回退', async () => {
  const data = { styleVersion: 2, bottomOffsetRatio: undefined as number | undefined };
  const storage = {
    get: vi.fn(async defaults => ({ ...defaults, ...data })),
    set: vi.fn(async patch => { Object.assign(data, patch); }),
  };
  expect((await loadSettings(storage)).bottomOffsetRatio).toBe(0);
  for (const bottomOffsetRatio of [0.25, 0]) {
    await saveSettings({ bottomOffsetRatio }, storage);
    expect((await loadSettings(storage)).bottomOffsetRatio).toBe(bottomOffsetRatio);
  }
  data.bottomOffsetRatio = Infinity;
  expect((await loadSettings(storage)).bottomOffsetRatio).toBe(0);
});
