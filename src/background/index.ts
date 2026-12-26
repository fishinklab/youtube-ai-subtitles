import { startDevReload } from './dev-reload';
import { loadSettings, resolveGeminiModel, saveAvailableModels, saveSettings } from '../shared/settings';
import { CACHE_CHANGED_KEY, CACHE_CLEARED_KEY, TASK_CENTER_STORAGE_KEY, TRANSLATION_TARGET_LANG } from '../shared/types';
import type { BackgroundRequest, RuntimeRequest, RuntimeResult, RuntimeUpdate, TranslationSnapshot } from '../shared/types';
import { deleteCachedTrack, listCachedTracks, clearCache, getCachedTrack, getCacheStats } from './cache-db';
import { GeminiError, testGeminiConnection } from './gemini-client';
import { createTranslationScheduler } from './scheduler';

import { createBadge, createTaskPublisher } from './task-center';

const badge = createBadge(chrome.action);
const scheduler = createTranslationScheduler({ onChange: createTaskPublisher(chrome.storage.local, badge) });
if (chrome.action) badge(0, false);
const ready = chrome.storage.local.get(TASK_CENTER_STORAGE_KEY).then(data => {
  const saved = data[TASK_CENTER_STORAGE_KEY];
  if (Array.isArray(saved)) scheduler.restore(saved);
}).catch(() => { console.warn('未能恢复后台翻译任务。'); });
let activeJobs = 0;
const checkPendingReload = process.env.RELEASE_BUILD === '1'
  ? undefined
  : startDevReload(() => activeJobs > 0);
let heartbeat: ReturnType<typeof setInterval> | undefined;

function keepWorkerAliveUntil(done: Promise<void>) {
  activeJobs++;
  // 仅在有翻译任务时刷新 MV3 空闲计时器，覆盖退避和长视频翻译。
  heartbeat ??= setInterval(() => { void chrome.runtime.getPlatformInfo().catch(() => {}); }, 20_000);
  void done.finally(() => {
    if (--activeJobs === 0) {
      clearInterval(heartbeat);
      heartbeat = undefined;
      checkPendingReload?.();
    }
  });
}

async function openVideo(videoId: string) {
  const tabs = await chrome.tabs.query({ url: 'https://www.youtube.com/*' });
  const existing = tabs.find(tab => {
    if (!tab.url) return false;
    const url = new URL(tab.url);
    return url.pathname === '/watch' && url.searchParams.get('v') === videoId;
  });
  if (existing?.id !== undefined) {
    await chrome.tabs.update(existing.id, { active: true });
    await chrome.windows.update(existing.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url: `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}` });
  }
}

async function handleRequest(message: BackgroundRequest, sender: chrome.runtime.MessageSender) {
  await ready;
  const tabId = sender.tab?.id;
  const frameId = sender.frameId ?? 0;
  function listener(videoId: string, requestId?: string, lang?: string) {
    if (tabId === undefined) return;
    return {
      id: `${tabId}:${frameId}`,
      onUpdate(update: TranslationSnapshot, sourceLang = lang!) {
        const payload: RuntimeUpdate = {
          type: 'TRANSLATION_UPDATE', videoId, sourceLang, requestId, ...update,
        };
        void chrome.tabs.sendMessage(tabId!, payload, { frameId }).catch(() => {});
      },
    };
  }
  switch (message.type) {
    case 'TRANSLATE': {
      const { snapshot, done } = scheduler.start(message,
        listener(message.video.videoId, message.requestId, message.track.languageCode));
      if (done) keepWorkerAliveUntil(done);
      return { ok: true, ...snapshot };
    }
    case 'ATTACH_TRANSLATION': {
      const snapshot = scheduler.attach(message.videoId, message.sourceLang,
        listener(message.videoId, message.requestId));
      return snapshot ? { ok: true, ...snapshot } : { ok: false, message: '没有进行中的精翻任务。' };
    }
    case 'GET_TASK_CENTER': {
      const completed = await listCachedTracks();
      return { ok: true, tasks: scheduler.list(), completed };
    }
    case 'CANCEL_TRANSLATION':
      return scheduler.cancel(message.videoId, message.sourceLang)
        ? { ok: true } : { ok: false, message: '任务已结束。' };
    case 'REMOVE_TASK':
      return scheduler.remove(message.videoId, message.sourceLang)
        ? { ok: true } : { ok: false, message: '只能移除已失败的任务。' };
    case 'RETRY_TASK': {
      const result = scheduler.retry(message.videoId, message.sourceLang);
      if (!result?.done) return { ok: false, message: '请打开视频重新精翻。' };
      keepWorkerAliveUntil(result.done);
      return { ok: true, ...result.snapshot };
    }
    case 'DELETE_CACHED_TRACK':
      await deleteCachedTrack(message.videoId, message.sourceLang, message.targetLang ?? TRANSLATION_TARGET_LANG);
      await chrome.storage.local.set({ [CACHE_CHANGED_KEY]: { ...message, revision: crypto.randomUUID() } });
      return { ok: true };
    case 'OPEN_VIDEO_TAB':
      await openVideo(message.videoId);
      return { ok: true };
    case 'CHECK_TRANSLATION':
      return scheduler.isActive(message.videoId, message.sourceLang)
        ? { ok: true } : { ok: false, message: '扩展后台翻译任务已中断，请重试。' };
    case 'GET_CACHED_TRACK':
      return { ok: true, track: await getCachedTrack(message.videoId, message.sourceLang, message.targetLang, message.videoMeta) ?? null };
    case 'GET_CACHE_STATS':
      return { ok: true, ...await getCacheStats() };
    case 'CLEAR_CACHE':
      await clearCache();
      await chrome.storage.local.set({ [CACHE_CLEARED_KEY]: crypto.randomUUID() });
      return { ok: true };
    case 'TEST_GEMINI_CONNECTION': {
      const settings = await loadSettings();
      const apiKey = (message.apiKey ?? settings.apiKey).trim();
      const requested = message.model ?? resolveGeminiModel(settings);
      const connection = await testGeminiConnection(apiKey, requested);
      const latest = await loadSettings();
      // 测试期间更换 Key 时，目录与模型选择仍对应当前配置。
      if (latest.apiKey.trim() === apiKey) {
        if (connection.fallbackFrom !== undefined && resolveGeminiModel(latest) === connection.fallbackFrom) {
          await saveSettings({ model: connection.model, customModel: '' });
        }
        await saveAvailableModels(apiKey, connection.availableModels).catch(() => {});
      }
      return connection;
    }
  }
}

function errorResponse(error: unknown): RuntimeResult {
  return { ok: false, message: error instanceof GeminiError ? error.message : '扩展后台操作失败，请稍后重试。' };
}

chrome.runtime.onMessage.addListener((message: RuntimeRequest | null, sender, reply) => {
  if (sender.id !== chrome.runtime.id || !message) return;

  switch (message.type) {
    case 'TRANSLATE':
    case 'ATTACH_TRANSLATION':
    case 'GET_TASK_CENTER':
    case 'CANCEL_TRANSLATION':
    case 'REMOVE_TASK':
    case 'RETRY_TASK':
    case 'DELETE_CACHED_TRACK':
    case 'OPEN_VIDEO_TAB':
    case 'CHECK_TRANSLATION':
    case 'GET_CACHED_TRACK':
    case 'GET_CACHE_STATS':
    case 'CLEAR_CACHE':
    case 'TEST_GEMINI_CONNECTION':
      void handleRequest(message, sender).then(reply, (error: unknown) => reply(errorResponse(error)));
      return true;
  }
});
