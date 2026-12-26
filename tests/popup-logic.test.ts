import { describe, expect, it, vi } from 'vitest';
import { defaultPage, relativeTime, runAction, taskStatus, CONNECTION_LABELS, connectionFallback, readModelSelection, validateApiKey } from '../src/popup/logic';
import { DEFAULT_SETTINGS, FLASH_MODEL, NEON_MODEL, resolveGeminiModel } from '../src/shared/settings';

describe('弹窗模型选择', () => {
  it('默认选中 Flash', () => {
    expect(readModelSelection(DEFAULT_SETTINGS)).toEqual({ model: 'gemini-3.8-flash', customModel: '' });
    expect(resolveGeminiModel(DEFAULT_SETTINGS)).toBe('gemini-3.8-flash');
  });

  it('使用自定义 ID，清空后恢复所选预设', () => {
    const model = { model: NEON_MODEL, customModel: ' gemini-custom ' };
    expect(readModelSelection(model)).toEqual({ model: 'gemini-4-neon', customModel: 'gemini-custom' });
    expect(resolveGeminiModel(model)).toBe('gemini-custom');
    expect(resolveGeminiModel({ ...model, customModel: ' ' })).toBe(NEON_MODEL);
  });

  it('保留旧版直接保存的自定义 ID', () => {
    const settings = { model: 'gemini-legacy' };
    const restored = readModelSelection(settings);
    expect(restored).toEqual({ model: FLASH_MODEL, customModel: 'gemini-legacy' });
    expect(resolveGeminiModel(restored)).toBe(resolveGeminiModel(settings));
  });
});

describe('弹窗连接测试', () => {
  it('回退到预设时选中对应卡片并清空自定义覆盖', () => {
    expect(connectionFallback({ model: NEON_MODEL, fallbackFrom: 'gemini-custom', availableModels: [] })).toEqual({
      selection: { model: NEON_MODEL, customModel: '' },
      message: '已连通 · 已自动切换至可用模型 gemini-4-neon',
    });
  });

  it('回退到非预设时让自定义输入框使用该模型', () => {
    const model = 'gemini-4-hydrogen';
    const fallback = connectionFallback({ model, fallbackFrom: NEON_MODEL, availableModels: [] });
    expect(fallback?.selection).toEqual({ model: FLASH_MODEL, customModel: model });
    expect(resolveGeminiModel(fallback!.selection)).toBe(model);
  });

  it('命中所选模型时不替换现有选择', () => {
    expect(connectionFallback({ model: FLASH_MODEL, availableModels: [] })).toBeUndefined();
  });

  it('忽略 Key 首尾空白，接受非固定前缀的 Key', () => {
    expect(validateApiKey('  example-key\n')).toEqual({ key: 'example-key' });
  });

  it('提示缺少 Key 或复制时夹入的空白和控制字符', () => {
    expect(validateApiKey('  ').error).toBe('请填写 Gemini API Key。');
    expect(validateApiKey('exam ple').error).toMatch(/重新复制/u);
    expect(validateApiKey('exam\u0000ple').error).toMatch(/重新复制/u);
  });

  it('区分尚未测试、已连通和连接失败', () => {
    expect(CONNECTION_LABELS).toEqual({
      unconfigured: '未配置',
      untested: '待测试',
      testing: '测试中',
      connected: '已连通',
      failed: '连接失败',
    });
  });
});

describe('任务页', () => {
  it('按有效输入选择初始页', () => {
    expect(defaultPage('  ')).toBe('settings');
    expect(defaultPage(' key ')).toBe('tasks');
  });

  it('按本地自然日计算相对时间', () => {
    const now = new Date(2026, 0, 1, 16);
    expect(relativeTime(+now - 5000, now)).toBe('刚刚');
    expect(relativeTime(+now - 1200000, now)).toBe('今天 15:40');
    expect(relativeTime(+new Date(2025, 11, 31, 23), now)).toBe('昨天');
  });

  it('状态包括进度、队列、限流和失败原因', () => {
    const task = { progressPercent: 48, translatedCues: 32 };
    expect(taskStatus({ ...task, status: 'running' })).toBe('流式精翻中 · 48% · 已出 32 句');
    expect(taskStatus({ ...task, status: 'running', notice: '限流' })).toBe('限流');
    expect(taskStatus({ ...task, status: 'queued' })).toBe('排队等待中');
    expect(taskStatus({ ...task, status: 'failed', errorMessage: '失败原因' })).toBe('失败原因');
  });

  const item = { videoId: 'abc', sourceLang: 'en', targetLang: 'zh-CN' };
  it.each(['CANCEL_TRANSLATION', 'REMOVE_TASK', 'DELETE_CACHED_TRACK', 'OPEN_VIDEO_TAB', 'RETRY_TASK'] as const)(
    '点击卡片操作 %s 只发对应消息', async type => {
      const send = vi.fn().mockResolvedValue({});
      const result = await runAction(type, item, send);
      expect(send).toHaveBeenCalledExactlyOnceWith(type === 'OPEN_VIDEO_TAB' ? { type, videoId: 'abc' }
        : type === 'DELETE_CACHED_TRACK' ? { type, ...item } : { type, videoId: 'abc', sourceLang: 'en' });
      expect(result).toBe(type === 'OPEN_VIDEO_TAB' ? 'close' : 'refresh');
    });

  it('重启后重试缺少源数据，打开视频', async () => {
    const send = vi.fn().mockRejectedValueOnce(new Error('请打开视频重新精翻。')).mockResolvedValue({});
    expect(await runAction('RETRY_TASK', item, send)).toBe('close');
    expect(send).toHaveBeenLastCalledWith({ type: 'OPEN_VIDEO_TAB', videoId: 'abc' });
  });
});
