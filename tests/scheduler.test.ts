import { trackCacheKey } from '../src/background/cache-db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTranslationScheduler } from '../src/background/scheduler';
import { GeminiError } from '../src/background/gemini-client';
import { subtitleLines } from '../src/content/subtitle-lookup';
import { cuesToSrt } from '../src/shared/srt';
import { DEFAULT_SETTINGS, FLASH_MODEL } from '../src/shared/settings';
import { TRANSLATION_TARGET_LANG } from '../src/shared/types';
import type { BackgroundRequest, CachedTrack, CaptionChunk, ModelOption, TranslationSnapshot } from '../src/shared/types';

function request(count = 5, currentIndex = 2): Extract<BackgroundRequest, { type: 'TRANSLATE' }> {
  return {
    type: 'TRANSLATE',
    video: { videoId: 'video', title: 'Title', author: 'Author', shortDescription: '' },
    track: { id: 'en', name: 'English', languageCode: 'en', kind: 'manual', isDefault: true },
    anchors: Array.from({ length: count }, (_, id) => ({
      id, startMs: id * 1_210_000, endMs: id * 1_210_000 + 234, text: `Line ${id}.`,
    })),
    currentTimeMs: currentIndex * 1_210_000,
    force: false,
  };
}

function validItems(chunk: CaptionChunk) {
  return [{ startId: chunk.anchors[0].id, endId: chunk.anchors.at(-1)!.id, en: 'Translation', zh: '译文' }];
}

function fixture() {
  const cache = new Map<string, CachedTrack>();
  return {
    cache,
    getCache: vi.fn(async (videoId: string, sourceLang: string, targetLang: string) =>
      cache.get(trackCacheKey(videoId, sourceLang, targetLang))),
    putCache: vi.fn(async (track: CachedTrack) => { cache.set(track.id, track); }),
    loadModels: vi.fn(async (): Promise<ModelOption[]> => []),
    listModels: vi.fn(async (): Promise<ModelOption[]> => []),
    loadSettings: vi.fn(async () => ({ ...DEFAULT_SETTINGS, apiKey: 'mock' })),
  };
}

const backupModel = 'gemini-3.8-flash-lite';
const backupModels = [{ id: backupModel, displayName: 'Flash Lite' }];
const congestion = (status = 503) => new GeminiError(
  status === 503 ? 'HTTP 503: UNAVAILABLE' : 'HTTP 429: RESOURCE_EXHAUSTED', 'transient', status,
);

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('精翻调度器', () => {
  it('请求和缓存记录都使用自定义模型 ID', async () => {
    const deps = fixture();
    deps.loadSettings.mockResolvedValue({ ...DEFAULT_SETTINGS, apiKey: 'mock', customModel: ' gemini-custom ' });
    const translate = vi.fn(async (_settings, _video, chunk: CaptionChunk) => validItems(chunk));
    const scheduler = createTranslationScheduler({ ...deps, translate });

    await scheduler.start(request(1, 0)).done;

    expect(translate.mock.calls[0][0].model).toBe('gemini-custom');
    expect(deps.putCache.mock.calls[0][0].model).toBe('gemini-custom');
  });

  it('首屏完成后最多三路并发，当前播放段先回推，其余段增量回推', async () => {
    const releases: (() => void)[] = [];
    const translate = vi.fn((_settings, _video, chunk: CaptionChunk) => new Promise<unknown[]>((resolve) => {
      releases.push(() => resolve(validItems(chunk)));
    }));
    const deps = fixture();
    const scheduler = createTranslationScheduler({ ...deps, translate });
    const updates: TranslationSnapshot[] = [];
    const { snapshot, done } = scheduler.start(request(), { id: 'tab', onUpdate: (update) => updates.push(update) });

    expect(snapshot.state).toEqual({ status: 'TRANSLATING', completed: 0, total: 5 });
    const order = [2, 3, 4, 1, 0];
    for (const [index, chunk] of order.entries()) {
      await vi.waitFor(() => expect(releases).toHaveLength([1, 4, 5, 5, 5][index]));
      expect(translate.mock.calls[index][2].index).toBe(chunk);
      await vi.waitFor(() => expect(updates.map(({ cues }) => cues?.[0].startId)).toEqual(order.slice(0, index)));
      expect(deps.putCache).not.toHaveBeenCalled();
      releases[index]();
    }
    await done;
    expect(deps.putCache).toHaveBeenCalledOnce();
    expect(updates.at(-1)?.state).toMatchObject({ status: 'READY', fallbackChunks: 0 });
    expect(updates.at(-1)?.cues?.map(({ startId }) => startId)).toEqual([0, 1, 2, 3, 4]);
  });

  it('只重试输出异常的一段，随后使用校验通过的译文', async () => {
    const translate = vi.fn((_settings, _video, chunk: CaptionChunk, retry?: boolean) =>
      Promise.resolve(chunk.index === 0 && !retry ? [] : validItems(chunk)));
    const deps = fixture();
    const scheduler = createTranslationScheduler({ ...deps, translate });
    await scheduler.start(request(2, 0)).done;

    expect(translate.mock.calls.filter(([, , chunk]) => chunk.index === 0).map(([, , , retry]) => retry))
      .toEqual([false, true]);
    expect(translate.mock.calls.filter(([, , chunk]) => chunk.index === 1)).toHaveLength(1);
    expect(deps.putCache.mock.calls[0][0].cues.map(({ zh }) => zh)).toEqual(['译文', '译文']);
  });

  it('持续低覆盖时保留原文，其余段正常完成', async () => {
    const translate = vi.fn(async (_settings, _video, chunk: CaptionChunk) => {
      if (chunk.index === 0) return [];
      if (chunk.index === 1) return [];
      return validItems(chunk);
    });
    const deps = fixture();
    const scheduler = createTranslationScheduler({ ...deps, translate });
    const onUpdate = vi.fn<(update: TranslationSnapshot) => void>();
    await scheduler.start(request(3, 0), { id: 'tab', onUpdate }).done;
    const result = onUpdate.mock.lastCall?.[0];
    expect(result?.state).toMatchObject({ status: 'READY', fallbackChunks: 2 });
    expect(result?.cues?.map(({ en, zh }) => [en, zh])).toEqual([['Line 0.', ''], ['Line 1.', ''], ['Translation', '译文']]);
    expect(translate.mock.calls.filter(([, , chunk]) => chunk.index === 1)).toHaveLength(2);
    expect(deps.putCache).not.toHaveBeenCalled();
  });

  it('HTTP 503 保持 1500/3500/7000 毫秒退避与进度提示', async () => {
    vi.useFakeTimers();
    const deps = fixture();
    const translate = vi.fn(async (_settings, _video, chunk: CaptionChunk) => validItems(chunk));
    for (let i = 0; i < 3; i++) translate.mockRejectedValueOnce(congestion());
    const onUpdate = vi.fn<(update: TranslationSnapshot) => void>();
    const scheduler = createTranslationScheduler({ ...deps, translate });
    const { done } = scheduler.start(request(2, 0), { id: 'tab', onUpdate });

    for (const [index, ms] of [1500, 3500, 7000].entries()) {
      await vi.advanceTimersByTimeAsync(ms - 1);
      expect(translate).toHaveBeenCalledTimes(index + 1);
      expect(onUpdate.mock.lastCall?.[0].state).toMatchObject({
        notice: `Google 节点拥堵，自动重试中（${index + 1}/3）…`,
      });
      await vi.advanceTimersByTimeAsync(1);
    }

    await done;
    expect(translate.mock.calls.map(([, , chunk]) => chunk.index)).toEqual([0, 0, 0, 0, 1]);
    expect(onUpdate.mock.lastCall?.[0].state).toMatchObject({ status: 'READY', fallbackChunks: 0 });
    expect(deps.loadModels).not.toHaveBeenCalled();
  });

  it('503 退避也保持视频 FIFO，前一视频完成后再启动下一视频', async () => {
    vi.useFakeTimers();
    const translate = vi.fn(async (_settings, _video, chunk: CaptionChunk) => validItems(chunk));
    translate.mockRejectedValueOnce(congestion());
    const scheduler = createTranslationScheduler({ ...fixture(), translate });
    const first = request(2, 0);
    const a = scheduler.start(first);
    await vi.advanceTimersByTimeAsync(0);
    expect(translate).toHaveBeenCalledOnce();
    const b = scheduler.start({ ...request(1, 0), video: { ...first.video, videoId: 'other' } });
    await vi.advanceTimersByTimeAsync(0);
    expect(scheduler.list().map(t => t.status)).toEqual(['running', 'queued']);
    expect(b.snapshot.state).toMatchObject({ notice: '排队精翻中 · 退出本页不中断' });
    expect(scheduler.attach('other')?.state).toEqual(b.snapshot.state);
    expect(translate).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1500);
    await Promise.all([a.done, b.done]);
    expect(translate.mock.calls.map(([, { videoId }, chunk]) => [videoId, chunk.index])).toEqual([
      ['video', 0], ['video', 0], ['video', 1], ['other', 0],
    ]);
  });

  it('429 遵循 Google 等待时间和抖动，提示秒数并暂停其他排队请求', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const translate = vi.fn(async (_settings, _video, chunk: CaptionChunk) => validItems(chunk));
    translate.mockRejectedValueOnce(new GeminiError('HTTP 429: retry', 'transient', 429, {
      retryable: true, retryDelayMs: 32_000,
    }));
    const scheduler = createTranslationScheduler({ ...fixture(), translate });
    const onUpdate = vi.fn<(update: TranslationSnapshot) => void>();
    const first = request(2, 0);
    const a = scheduler.start(first, { id: 'tab', onUpdate });
    const b = scheduler.start({ ...request(1, 0), video: { ...first.video, videoId: 'other' } });
    await vi.advanceTimersByTimeAsync(32_124);
    expect(translate).toHaveBeenCalledOnce();
    expect(onUpdate.mock.lastCall?.[0].state).toMatchObject({
      notice: '触发限流，按 Google 建议等待 33 秒后重试（1/3）…',
    });
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all([a.done, b.done]);
    expect(translate).toHaveBeenCalledTimes(4);
    expect(onUpdate.mock.lastCall?.[0].state).toMatchObject({ status: 'READY', fallbackChunks: 0 });
  });

  it('429 缺少等待时间时退避三次，持续限流则保留诊断并停止发请求', async () => {
    const deps = fixture();
    const translate = vi.fn(async (): Promise<unknown[]> => { throw congestion(429); });
    const delay = vi.fn(async (_ms: number) => {});
    const onUpdate = vi.fn<(update: TranslationSnapshot) => void>();
    const scheduler = createTranslationScheduler({ ...deps, translate, delay });

    await scheduler.start(request(3, 0), { id: 'tab', onUpdate }).done;

    expect(translate).toHaveBeenCalledTimes(4);
    expect(delay.mock.calls.flat()).toEqual([5000, 15000, 30000]);
    expect(onUpdate.mock.calls.map(([{ state }]) => state.status === 'TRANSLATING' && state.notice).filter(Boolean))
      .toEqual([5, 15, 30].map((seconds, i) => `触发限流，自动等待 ${seconds} 秒后重试（${i + 1}/3）…`));
    expect(onUpdate.mock.lastCall?.[0].state).toMatchObject({ status: 'ERROR', message: 'HTTP 429: RESOURCE_EXHAUSTED' });
    expect(deps.putCache).not.toHaveBeenCalled();
  });

  it('Google 建议等待超过 65 秒时，直接显示诊断，不提前请求', async () => {
    const translate = vi.fn(async (): Promise<unknown[]> => {
      throw new GeminiError('HTTP 429: Please retry in 90s.', 'transient', 429, { retryDelayMs: 90_000 });
    });
    const delay = vi.fn(async (_ms: number) => {});
    const onUpdate = vi.fn<(update: TranslationSnapshot) => void>();
    const scheduler = createTranslationScheduler({ ...fixture(), translate, delay });

    await scheduler.start(request(3, 0), { id: 'tab', onUpdate }).done;

    expect(translate).toHaveBeenCalledOnce();
    expect(delay).not.toHaveBeenCalled();
    expect(onUpdate.mock.lastCall?.[0].state).toMatchObject({ status: 'ERROR', message: expect.stringContaining('90s') });
  });

  it.each(['unavailable', 'success', 'failure'] as const)('零配额不短重试，备用模型 %s', async (fallback) => {
    const deps = fixture();
    if (fallback !== 'unavailable') deps.loadModels.mockResolvedValue(backupModels);
    const error = new GeminiError('HTTP 429: Quota exceeded, limit: 0', 'transient', 429, {
      retryable: false, retryDelayMs: 1500,
    });
    const translate = vi.fn(async ({ model }, _video, chunk: CaptionChunk) => {
      if (model === FLASH_MODEL) throw error;
      if (fallback === 'failure') throw congestion(429);
      return validItems(chunk);
    });
    const delay = vi.fn(async (_ms: number) => {});
    const onUpdate = vi.fn<(update: TranslationSnapshot) => void>();
    const scheduler = createTranslationScheduler({ ...deps, translate, delay });

    await scheduler.start(request(3, 0), { id: 'tab', onUpdate }).done;

    expect(delay).not.toHaveBeenCalled();
    expect(translate.mock.calls.map(([{ model }]) => model)).toEqual([
      FLASH_MODEL, ...Array(fallback === 'success' ? 3 : Number(fallback === 'failure')).fill(backupModel),
    ]);
    if (fallback === 'success') {
      expect(onUpdate.mock.lastCall?.[0].state).toMatchObject({ status: 'READY', fallbackChunks: 0 });
      expect(deps.putCache).toHaveBeenCalledOnce();
    } else {
      expect(onUpdate.mock.lastCall?.[0].state).toMatchObject({
        status: 'ERROR', message: expect.stringContaining(error.message),
      });
      expect(deps.putCache).not.toHaveBeenCalled();
    }
  });

  it.each([true, false])('主模型退避耗尽后，切换模型并继续等待中的段，本地模型列表=%s', async (stored) => {
    const deps = fixture();
    deps.loadModels.mockResolvedValue(stored ? backupModels : []);
    deps.listModels.mockResolvedValue(backupModels);
    const translate = vi.fn(async ({ model }, _video, chunk: CaptionChunk) => {
      if (model === FLASH_MODEL) throw congestion();
      return validItems(chunk);
    });
    const delay = vi.fn(async (_ms: number) => {});
    const onUpdate = vi.fn<(update: TranslationSnapshot) => void>();
    const scheduler = createTranslationScheduler({ ...deps, translate, delay });
    await scheduler.start(request(5, 0), { id: 'tab', onUpdate }).done;

    expect(delay.mock.calls.flat()).toEqual([1500, 3500, 7000]);
    expect(deps.loadModels).toHaveBeenCalledExactlyOnceWith('mock');
    expect(deps.listModels).toHaveBeenCalledTimes(stored ? 0 : 1);
    const firstBackup = translate.mock.calls.findIndex(([{ model }]) => model === backupModel);
    expect(firstBackup).toBe(4);
    expect(translate.mock.calls.slice(firstBackup).map(([{ model }, , chunk]) => [model, chunk.index]))
      .toEqual([0, 1, 2, 3, 4].map((index) => [backupModel, index]));
    const notice = `主模型拥堵，已自动切换备用模型 ${backupModel} 继续精翻`;
    expect(onUpdate.mock.calls.some(([{ state }]) => state.status === 'TRANSLATING' && state.notice === notice)).toBe(true);
    expect(onUpdate.mock.lastCall?.[0].state).toMatchObject({ status: 'READY', notice, fallbackChunks: 0 });
    expect(deps.putCache).toHaveBeenCalledOnce();
    expect((await deps.loadSettings()).model).toBe(FLASH_MODEL);
  });

  it('单段主备模型都拥堵时保留原文，其他译文仍可渲染和导出且结果不缓存', async () => {
    const deps = fixture();
    deps.loadModels.mockResolvedValue(backupModels);
    const translate = vi.fn(async (_settings, _video, chunk: CaptionChunk) => {
      if (chunk.index === 1) throw congestion();
      return validItems(chunk);
    });
    const onUpdate = vi.fn<(update: TranslationSnapshot) => void>();
    const scheduler = createTranslationScheduler({ ...deps, translate, delay: async () => {} });
    await scheduler.start(request(5, 0), { id: 'tab', onUpdate }).done;

    const result = onUpdate.mock.lastCall?.[0];
    expect(result?.state).toMatchObject({ status: 'READY', fallbackChunks: 1, congestedChunks: 1 });
    expect(result?.cues?.map(({ zh }) => zh)).toEqual(['译文', '', '译文', '译文', '译文']);
    expect(subtitleLines(result!.cues![1], { mode: 'bilingual', chineseFirst: true })).toEqual([
      { language: 'en', text: 'Line 1.' },
    ]);
    const exported = cuesToSrt(result!.cues!, 'bilingual');
    expect(exported).toContain('Line 1.');
    expect(exported).toContain('译文\nTranslation');
    expect(deps.putCache).not.toHaveBeenCalled();
  });

  it('后续段遇到日限额时保留首段译文和原始配额诊断，结果不缓存', async () => {
    const deps = fixture();
    const error = new GeminiError('今日请求配额（RPD）已达上限（原始信息: RequestsPerDay）', 'transient', 429, {
      retryable: false,
    });
    const translate = vi.fn(async (_settings, _video, chunk: CaptionChunk) => {
      if (chunk.index > 0) throw error;
      return validItems(chunk);
    });
    const onUpdate = vi.fn<(update: TranslationSnapshot) => void>();
    const scheduler = createTranslationScheduler({ ...deps, translate });
    await scheduler.start(request(3, 0), { id: 'tab', onUpdate }).done;

    expect(translate).toHaveBeenCalledTimes(3);
    expect(onUpdate.mock.lastCall?.[0].state).toMatchObject({
      status: 'READY', fallbackChunks: 2, congestedChunks: 2, notice: error.message,
    });
    expect(onUpdate.mock.lastCall?.[0].cues?.map(({ zh }) => zh)).toEqual(['译文', '', '']);
    expect(deps.putCache).not.toHaveBeenCalled();
  });

  it('全段失败才透传真实 HTTP 错误，模型列表查询失败也能释放任务并重试', async () => {
    const deps = fixture();
    deps.listModels.mockRejectedValue(new Error('模型列表查询失败'));
    const translate = vi.fn(async (_settings, _video, _chunk: CaptionChunk): Promise<unknown[]> => { throw congestion(); });
    const scheduler = createTranslationScheduler({ ...deps, translate, delay: async () => {} });
    const onUpdate = vi.fn();
    const { done } = scheduler.start(request(3, 0), { id: 'tab', onUpdate });
    expect(scheduler.isActive('video', 'en')).toBe(true);
    await done;
    expect(scheduler.isActive('video', 'en')).toBe(false);
    expect(onUpdate.mock.calls.filter(([{ state }]) => state.status === 'ERROR')).toEqual([
      [{ state: { status: 'ERROR', message: 'HTTP 503: UNAVAILABLE' }, cues: undefined }],
    ]);
    expect(deps.listModels).toHaveBeenCalledOnce();
    expect(deps.putCache).not.toHaveBeenCalled();

    translate.mockImplementation(async (_settings, _video, chunk) => validItems(chunk));
    await scheduler.start(request(3, 0)).done;
    expect(deps.putCache).toHaveBeenCalledOnce();
  });

  it('全部段落都未匹配时提示校验错误，不缓存空译文', async () => {
    const deps = fixture();
    const onUpdate = vi.fn();
    const scheduler = createTranslationScheduler({ ...deps, translate: async () => [] });
    await scheduler.start(request(1, 0), { id: 'tab', onUpdate }).done;
    expect(onUpdate.mock.calls.at(-1)?.[0].state.message).toContain('未能匹配');
    expect(deps.putCache).not.toHaveBeenCalled();
  });

  it('锁住正在查缓存或翻译的同源任务，重复触发可订阅进度', async () => {
    const deps = fixture();
    const translate = vi.fn(async (_settings, _video, chunk: CaptionChunk) => validItems(chunk));
    const scheduler = createTranslationScheduler({ ...deps, translate });
    const listener = vi.fn();
    const primary = scheduler.start(request(2, 0));
    const duplicate = scheduler.start({ ...request(2, 1), force: true }, { id: 'other-tab', onUpdate: listener });
    expect(duplicate.snapshot).toEqual({ ...primary.snapshot, cues: [] });
    expect(duplicate.done).toBeUndefined();
    await primary.done;
    expect(translate).toHaveBeenCalledTimes(2);
    expect(deps.getCache).toHaveBeenCalledOnce();
    expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ state: expect.objectContaining({ status: 'READY' }) }));
  });

  it('缓存命中不再调用 API，主动强制重翻才绕过缓存', async () => {
    const deps = fixture();
    const translate = vi.fn(async (_settings, _video, chunk: CaptionChunk) => validItems(chunk));
    const scheduler = createTranslationScheduler({ ...deps, translate });
    await scheduler.start(request(1, 0)).done;
    const onUpdate = vi.fn();
    await scheduler.start({ ...request(0), force: false }, { id: 'tab', onUpdate }).done;
    expect(deps.getCache).toHaveBeenLastCalledWith('video', 'en', TRANSLATION_TARGET_LANG, request().video);
    expect(translate).toHaveBeenCalledOnce();
    expect(onUpdate).toHaveBeenCalledWith(expect.objectContaining({
      state: expect.objectContaining({ status: 'READY' }),
      cues: deps.putCache.mock.calls[0][0].cues,
    }));

    await scheduler.start({ ...request(1, 0), force: true }).done;
    expect(translate).toHaveBeenCalledTimes(2);
    expect(deps.putCache).toHaveBeenCalledTimes(2);
    expect(deps.getCache).toHaveBeenCalledTimes(2);
  });

  it('多个视频共享同一个请求名额', async () => {
    const release: Array<() => void> = [];
    const translate = vi.fn((_settings, _video, chunk: CaptionChunk) => new Promise<unknown[]>((resolve) => {
      release.push(() => resolve(validItems(chunk)));
    }));
    const scheduler = createTranslationScheduler({ ...fixture(), translate });
    const first = request(2, 0);
    const a = scheduler.start(first);
    const b = scheduler.start({ ...first, video: { ...first.video, videoId: 'another' } });
    for (let index = 0; index < 4; index++) {
      await vi.waitFor(() => expect(translate).toHaveBeenCalledTimes(index + 1));
      expect(release).toHaveLength(index + 1);
      release[index]();
    }
    await Promise.all([a.done, b.done]);
  });

  it('鉴权错误回推中文提示并释放锁，失败结果不缓存', async () => {
    const deps = fixture();
    const translate = vi.fn(async (_settings, _video, _chunk: CaptionChunk): Promise<unknown[]> => {
      throw new GeminiError('API Key 无效。', 'request');
    });
    const scheduler = createTranslationScheduler({ ...deps, translate });
    const onUpdate = vi.fn();
    await scheduler.start(request(6, 0), { id: 'tab', onUpdate }).done;
    expect(onUpdate).toHaveBeenLastCalledWith(expect.objectContaining({
      state: { status: 'ERROR', message: 'API Key 无效。' },
    }));
    expect(translate).toHaveBeenCalledTimes(6);
    expect(deps.putCache).not.toHaveBeenCalled();
    translate.mockImplementation(async (_settings, _video, chunk) => validItems(chunk));
    await scheduler.start(request(1, 0)).done;
    expect(deps.putCache).toHaveBeenCalledOnce();
  });
});

function shortRequest() {
  const req = request(5, 0);
  req.anchors.forEach((a, i) => Object.assign(a, { startMs: i * 1000, endMs: i * 1000 + 900 }));
  return req;
}

const line = (id: number) => ({ startId: id, endId: id, en: 'Line', zh: '译文' });

it('流式首句立即推送，其后每三句或 300ms 推送，结束前进度上限为 99%', async () => {
  vi.useFakeTimers();
  const deps = fixture();
  const updates: TranslationSnapshot[] = [];
  let push!: (cue: ReturnType<typeof line>) => void;
  let finish!: () => void;
  const scheduler = createTranslationScheduler({ ...deps, translate: (_s, _v, _c, _r, emit) =>
    new Promise(resolve => {
      push = emit!;
      finish = () => resolve([0, 1, 2, 3, 4].map(line));
    }) });
  const job = scheduler.start(shortRequest(), { id: 'tab', onUpdate: u => updates.push(u) });
  await vi.advanceTimersByTimeAsync(0);
  push(line(0));
  expect(updates[0].state).toMatchObject({ translatedCues: 1, progressPercent: 20, completed: 0 });
  push(line(1));
  await vi.advanceTimersByTimeAsync(299);
  expect(updates).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(updates[1].state).toMatchObject({ progressPercent: 40 });
  [2, 3, 4].map(line).forEach(push);
  expect(updates[2].state).toMatchObject({ translatedCues: 5, progressPercent: 99 });
  expect(updates.map(u => u.cues?.length)).toEqual([1, 1, 3]);
  expect(scheduler.start(shortRequest()).snapshot.cues).toHaveLength(5);
  expect(deps.putCache).not.toHaveBeenCalled();
  finish();
  await job.done;
  expect(deps.putCache).toHaveBeenCalledOnce();
});

it.each([true, false])('截断或覆盖不足只修复一次，合并两次的有效字幕并补原文，断流=%s', async broken => {
  const deps = fixture();
  const updates: TranslationSnapshot[] = [];
  const attempts: boolean[] = [];
  const scheduler = createTranslationScheduler({ ...deps, translate: async (_s, _v, _c, retry, emit) => {
    attempts.push(!!retry);
    const items = retry ? [line(4)] : [line(0), line(1), line(2)];
    items.forEach(emit!);
    if (broken) throw new GeminiError('断流', 'output');
    return items;
  } });
  await scheduler.start(shortRequest(), { id: 'tab', onUpdate: u => updates.push(u) }).done;
  expect(attempts).toEqual([false, true]);
  expect(updates.at(-1)?.cues?.map(c => [c.startId, c.endId])).toEqual([[0, 2], [3, 3], [4, 4]]);
  expect(updates.at(-1)?.state).toMatchObject({ status: 'READY', fallbackChunks: 1 });
  expect(updates.at(-1)?.cues?.map(c => c.zh)).toEqual(['译文译文译文', '', '译文']);
  expect(deps.putCache).not.toHaveBeenCalled();
});

it('流式、重连、最终回推和缓存使用同一短句时间轴，锚点覆盖只计一次', async () => {
  const deps = fixture();
  const updates: TranslationSnapshot[] = [];
  const req = shortRequest();
  const item = { ...line(0), endId: 1, zh: '先把所有的字幕都读进来。然后再跟着说话的节奏逐句显示。', en: 'Read first. Then show each line.' };
  let snapshot: TranslationSnapshot | undefined;
  const scheduler = createTranslationScheduler({ ...deps, translate: async (_s, _v, _c, _r, emit) => {
    emit!(item);
    snapshot = scheduler.start(req).snapshot;
    return [item, line(2), line(3), line(4)];
  } });
  await scheduler.start(req, { id: 'tab', onUpdate: u => updates.push(u) }).done;
  expect(updates[0].state).toMatchObject({ progressPercent: 40 });
  expect(updates[0].cues).toHaveLength(2);
  expect(snapshot?.cues).toEqual(updates[0].cues);
  expect(updates.at(-1)?.cues?.slice(0, 2)).toEqual(updates[0].cues);
  expect(deps.putCache.mock.calls[0][0].cues).toEqual(updates.at(-1)?.cues);
});

it('认领已出字幕，取消排队及流式任务，立即释放槽位', async () => {
  const deps = fixture();
  const calls: string[] = [];
  let activeSignal: AbortSignal | undefined;
  const scheduler = createTranslationScheduler({
    ...deps,
    translate: async (_, video, chunk, _repair, onCue, signal) => {
      calls.push(video.videoId);
      if (video.videoId !== 'video') return validItems(chunk);
      activeSignal = signal;
      onCue!(validItems(chunk)[0]);
      return new Promise((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason)));
    },
  });
  const first = request(1, 0);
  const a = scheduler.start(first);
  const b = scheduler.start({ ...first, video: { ...first.video, videoId: 'skip' } });
  const c = scheduler.start({ ...first, video: { ...first.video, videoId: 'next' } });
  await vi.waitFor(() => expect(activeSignal).toBeDefined());
  const onUpdate = vi.fn();
  expect(scheduler.attach('video', undefined, { id: 'new', onUpdate })).toMatchObject({
    sourceLang: 'en', state: { translatedCues: 1 }, cues: [{ zh: '译文' }],
  });
  expect(scheduler.cancel('skip', 'en')).toBe(true);
  expect(scheduler.cancel('video', 'en')).toBe(true);
  expect(activeSignal!.aborted).toBe(true);
  expect(onUpdate).toHaveBeenCalled();
  expect(scheduler.list()).toMatchObject([{ videoId: 'next', status: 'running' }]);
  await Promise.all([a.done, b.done, c.done]);
  expect(calls).toEqual(['video', 'next']);
  expect(deps.putCache).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    videoId: 'next', videoTitle: 'Title', author: 'Author', completedAt: expect.any(Number),
  }), expect.any(AbortSignal));
});

it('重启恢复中断记录，只允许有上下文的失败任务直接重试', async () => {
  const deps = fixture();
  deps.loadSettings.mockResolvedValueOnce({ ...DEFAULT_SETTINGS, apiKey: '' });
  const scheduler = createTranslationScheduler({ ...deps, translate: async (_, __, chunk) => validItems(chunk) });
  const a = scheduler.start(request(1, 0));
  const restored = createTranslationScheduler();
  restored.restore(scheduler.list());
  expect(restored.list()).toMatchObject([{ status: 'failed', errorMessage: '后台翻译曾因浏览器休眠中断，请打开视频重新精翻' }]);
  expect(restored.retry('video', 'en')).toBeUndefined();
  expect(restored.remove('video', 'en')).toBe(true);
  expect(restored.list()).toEqual([]);
  await a.done;
  expect(scheduler.list()[0].status).toBe('failed');
  await scheduler.retry('video', 'en')!.done;
  expect(scheduler.list()).toEqual([]);
  expect(deps.putCache).toHaveBeenCalledOnce();
});

it('取消退避不会重新发请求或残留计时器', async () => {
  vi.useFakeTimers();
  const translate = vi.fn().mockRejectedValue(congestion(429));
  const scheduler = createTranslationScheduler({ ...fixture(), translate });
  const job = scheduler.start(request());
  await vi.advanceTimersByTimeAsync(0);
  expect(vi.getTimerCount()).toBe(1);
  scheduler.cancel('video', 'en');
  await job.done;
  expect(vi.getTimerCount()).toBe(0);
  expect(translate).toHaveBeenCalledOnce();
});

it.each([429, 503])('并发中遇到 %i 即暂停派发，在途流结束后串行退避并完成', async status => {
  const calls: number[] = [];
  const waits: number[] = [];
  let active = 0;
  let congested = false;
  let maxAfter = 0;
  const scheduler = createTranslationScheduler({
    ...fixture(),
    delay: async ms => { waits.push(ms); },
    translate: async (_, __, chunk) => {
      calls.push(chunk.index);
      active++;
      if (congested) maxAfter = Math.max(maxAfter, active);
      try {
        await Promise.resolve();
        if (chunk.index === 1 && !congested) {
          congested = true;
          throw congestion(status);
        }
        await new Promise(resolve => setTimeout(resolve, 5));
        return chunk.anchors.map(({ id }) => ({ i: id, z: '译文' }));
      } finally { active--; }
    },
  });
  await scheduler.start(request(8, 0)).done;
  expect(calls).toEqual([0, 1, 2, 3, 1, 4, 5, 6, 7]);
  expect(maxAfter).toBe(1);
  expect(waits).toEqual([status === 429 ? 5000 : 1500]);
});
