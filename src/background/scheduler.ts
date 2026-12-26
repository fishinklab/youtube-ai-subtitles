import { splitCueSegments, splitLongCues } from '../shared/cue-splitter';
import { alignTranslatedCues, fillUntranslatedGaps, mergeTranslatedCues } from '../shared/aligner';
import { buildPriorityOrder, chunkAnchors, findCurrentChunkIndex } from '../shared/chunker';
import { loadAvailableModels, loadSettings, resolveGeminiModel } from '../shared/settings';
import { TRANSLATION_TARGET_LANG } from '../shared/types';
import type {
  BackgroundRequest, CachedTrack, CaptionChunk, PanelState, TaskItem, TranslatedCue, TranslationSnapshot, UserSettings,
} from '../shared/types';
import { getCachedTrack, putCachedTrack, trackCacheKey } from './cache-db';
import { GeminiError, listGenerateContentModels, pickCongestionFallbackModel, translateGeminiChunk } from './gemini-client';

const CONGESTION_BACKOFF_MS = [1500, 3500, 7000] as const;
const RATE_LIMIT_BACKOFF_MS = [5000, 15000, 30000] as const;
const MAX_RATE_LIMIT_WAIT_MS = 65_000;

function rateLimitWait(error: GeminiError, attempt: number): number | undefined {
  if (error.retryable === false || attempt >= RATE_LIMIT_BACKOFF_MS.length) return;
  const suggested = error.retryDelayMs;
  if (suggested === undefined) return RATE_LIMIT_BACKOFF_MS[attempt];
  // 超出自动等待窗口时直接提示，避免早于 Google 指定时间再次请求。
  if (suggested > MAX_RATE_LIMIT_WAIT_MS) return;
  return Math.min(MAX_RATE_LIMIT_WAIT_MS, Math.ceil(suggested) + Math.floor(Math.random() * 250));
}

function isCongestion(error: unknown): error is GeminiError {
  return error instanceof GeminiError && (error.status === 503 || error.status === 429);
}

type TranslationRequest = Extract<BackgroundRequest, { type: 'TRANSLATE' }>;

interface TranslationListener {
  id: string;
  onUpdate: (update: TranslationSnapshot) => void;
}

interface TranslationJob {
  controller: AbortController;
  item: TaskItem;
  execute: () => Promise<void>;
  finish: () => void;
  anchors: TranslationRequest['anchors'];
  state: PanelState;
  listeners: Map<string, TranslationListener['onUpdate']>;
  published: Map<number, TranslatedCue[]>;
}

interface SchedulerDependencies {
  onChange: (tasks: TaskItem[], immediate: boolean, success: boolean) => void;
  translate: typeof translateGeminiChunk;
  getCache: typeof getCachedTrack;
  putCache: typeof putCachedTrack;
  loadSettings: () => Promise<UserSettings>;
  loadModels: typeof loadAvailableModels;
  listModels: typeof listGenerateContentModels;
  delay: (ms: number) => Promise<void>;
}

interface ChunkResult {
  cues: TranslatedCue[];
  usedFallback: boolean;
}

export function createTranslationScheduler(dependencies: Partial<SchedulerDependencies> = {}) {
  const {
    translate = translateGeminiChunk,
    getCache = getCachedTrack,
    putCache = putCachedTrack,
    loadSettings: readSettings = loadSettings,
    loadModels = loadAvailableModels,
    listModels = listGenerateContentModels,
    delay: customDelay, onChange,
  } = dependencies;
  const jobs = new Map<string, TranslationJob>();
  const tasks = new Map<string, TaskItem>();
  const retries = new Map<string, TranslationRequest>();
  const list = () => Array.from(tasks.values(), item => ({ ...item }));
  const changed = (immediate = true, success = false) => onChange?.(list(), immediate, success);

  function restore(saved: TaskItem[]) {
    let interrupted = false;
    for (const item of saved) {
      if (item.status === 'failed') tasks.set(item.id, item);
      else {
        interrupted = true;
        tasks.set(item.id, {
          ...item, status: 'failed', updatedAt: Date.now(), notice: undefined,
          errorMessage: '后台翻译曾因浏览器休眠中断，请打开视频重新精翻',
        });
      }
    }
    if (interrupted) changed();
  }

  // Map 保持入队顺序。一个视频独占槽位直至全部分段及退避结束。
  function pump() {
    const next: TranslationJob | undefined = jobs.values().next().value;
    if (!next || next.item.status !== 'queued') return;
    next.item.status = 'running';
    if (next.state.status === 'TRANSLATING' && next.state.notice) {
      publish(next, { status: 'TRANSLATING', completed: 0, total: next.state.total });
    }
    next.item.updatedAt = Date.now();
    changed();
    void next.execute();
  }

  function publish(job: TranslationJob, state: PanelState, cues?: TranslatedCue[]) {
    if (job.controller.signal.aborted) return;
    job.state = state;
    if (state.status === 'TRANSLATING') {
      Object.assign(job.item, {
        completedChunks: state.completed, progressPercent: state.progressPercent ?? 0,
        translatedCues: state.translatedCues ?? 0, notice: state.notice, updatedAt: Date.now(),
      });
      changed(false);
    }
    for (const listener of job.listeners.values()) {
      try {
        listener({ state, cues });
      } catch {
        // 投递失败不影响其他订阅者及翻译任务。
      }
    }
  }

  async function run(
    job: TranslationJob, request: TranslationRequest, chunks: CaptionChunk[], sourceLang: string,
  ): Promise<void> {
    const { signal } = job.controller;
    function delay(ms: number) {
      signal.throwIfAborted();
      if (customDelay) return customDelay(ms);
      return new Promise<void>((resolve, reject) => {
        const cancel = () => { clearTimeout(timer); reject(signal.reason); };
        const timer = setTimeout(() => {
          signal.removeEventListener('abort', cancel);
          resolve();
        }, ms);
        signal.addEventListener('abort', cancel, { once: true });
      });
    }
    const { video, force, currentTimeMs } = request;
    const storedSettings = await readSettings().catch(() => {
      throw new GeminiError('扩展后台无法读取本机设置，请重新加载扩展。', 'request');
    });
    signal.throwIfAborted();
    const settings = { ...storedSettings, model: resolveGeminiModel(storedSettings) };
    const cached = force ? undefined : await getCache(video.videoId, sourceLang, TRANSLATION_TARGET_LANG, video).catch(() => {
      throw new GeminiError('扩展后台无法读取字幕缓存，请检查浏览器存储权限。', 'request');
    });
    if (cached) {
      publish(job, { status: 'READY', mode: settings.mode, fromCache: true, fallbackChunks: cached.fallbackChunks, transcript: cached.transcript }, cached.cues);
      return;
    }
    if (!chunks.length) {
      publish(job, { status: 'NO_CAPTIONS' });
      return;
    }
    if (!settings.apiKey.trim()) throw new GeminiError('请先在扩展设置中填写 Gemini API Key。', 'request');

    const total = chunks.length;
    const current = findCurrentChunkIndex(chunks, currentTimeMs);
    const order = buildPriorityOrder(total, current);
    let fallbackChunks = 0;
    let congestedChunks = 0;
    let failure: GeminiError | undefined;
    let rateLimitFailure: GeminiError | undefined;
    let blockedModelError: GeminiError | undefined;
    const primaryModel = settings.model;
    let model = primaryModel;
    let retryNotice: string | undefined;
    let fallbackNotice: string | undefined;
    let fallbackCandidate: Promise<string | undefined> | undefined;

    // 首次拥堵后，在途流自然结束。重试、修复和后续块共用同一条串行队列。
    let concurrency = 3;
    const active = new Set<Promise<unknown[]>>();
    let serial = Promise.resolve();
    let completed = 0;
    const positions = new Map(request.anchors.map((anchor, i) => [anchor.id, i]));
    function progress(cues?: TranslatedCue[]) {
      const notice = retryNotice ?? fallbackNotice;
      let translatedCues = 0;
      let covered = 0;
      // 播放位置可能落在末段，按实际覆盖的锚点数累计，避免起步就显示 99%。
      for (const group of job.published.values()) {
        for (const cue of group) {
          if (!cue.zh) continue;
          translatedCues++;
          covered += positions.get(cue.endId)! - positions.get(cue.startId)! + 1;
        }
      }
      const progressPercent = Math.min(99, Math.floor(covered * 100 / request.anchors.length));
      publish(job, { status: 'TRANSLATING', completed, total, translatedCues, progressPercent, ...(notice && { notice }) }, cues && splitCueSegments(cues, request.anchors));
    }

    function publishChunk(index: number, result: ChunkResult) {
      if (result.usedFallback) fallbackChunks++;
      job.published.set(index, result.cues);
      completed++;
      progress(result.cues);
    }

    async function findFallback() {
      const stored = await loadModels(settings.apiKey).catch(() => []);
      if (stored.length) return pickCongestionFallbackModel(stored, [primaryModel]);
      signal.throwIfAborted();
      const controller = new AbortController();
      const abort = () => controller.abort();
      const timeout = setTimeout(abort, 10_000);
      signal.addEventListener('abort', abort, { once: true });
      try {
        const available = await listModels(settings.apiKey, controller.signal).catch(() => []);
        return pickCongestionFallbackModel(available, [primaryModel]);
      } finally {
        clearTimeout(timeout);
        signal.removeEventListener('abort', abort);
      }
    }

    async function processChunk(chunk: CaptionChunk): Promise<ChunkResult> {
      let congestionRetries = 0;
      let rateLimitRetries = 0;

      const received: unknown[] = [];
      let pending = 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      function flush() {
        clearTimeout(timer);
        timer = undefined;
        if (!pending) return;
        pending = 0;
        const { cues } = alignTranslatedCues(received, chunk.anchors);
        if (!cues.length) return;
        const previous = new Map(job.published.get(chunk.index)?.map(cue => [cue.startId, cue]));
        job.published.set(chunk.index, cues);
        const delta = cues.filter(cue => previous.get(cue.startId)?.endId !== cue.endId);
        if (delta.length) progress(delta);
      }
      function onCue(item: unknown) {
        received.push(item);
        pending++;
        if (!job.published.has(chunk.index) || pending >= 3) flush();
        else timer ??= setTimeout(flush, 300);
      }

      async function requestItems(repair: boolean): Promise<unknown[]> {
        const send = () => {
          signal.throwIfAborted();
          if (blockedModelError) throw blockedModelError;
          return translate({ ...settings, model }, video, chunk, repair, onCue, signal);
        };

        let initialError: GeminiError | undefined;
        const attemptedModel = model;
        if (concurrency > 1) {
          const pending = send();
          active.add(pending);
          try {
            return await pending;
          } catch (error) {
            if (!isCongestion(error)) throw error;
            concurrency = 1;
            initialError = error;
          } finally {
            active.delete(pending);
          }
        }

        const previous = serial;
        let release!: () => void;
        serial = new Promise<void>(resolve => { release = resolve; });
        try {
          await previous;
          if (active.size) await Promise.allSettled(active);
          signal.throwIfAborted();
          if (blockedModelError) throw blockedModelError;
          // 排队期间可能已有其他块切换了模型，旧模型的错误不再适用。
          return await retrySerial(attemptedModel === model ? initialError : undefined);
        } finally {
          retryNotice = undefined;
          release();
        }

        async function retrySerial(firstError?: GeminiError): Promise<unknown[]> {
          for (;;) {
            try {
              if (firstError) throw firstError;
              return await send();
            } catch (error) {
              firstError = undefined;
              signal.throwIfAborted();
              if (error instanceof GeminiError && error.status === 429) {
                const waitMs = rateLimitWait(error, rateLimitRetries);
                if (waitMs !== undefined) {
                  rateLimitRetries++;
                  const strategy = error.retryDelayMs === undefined ? '自动' : '按 Google 建议';
                  retryNotice = `触发限流，${strategy}等待 ${Math.ceil(waitMs / 1000)} 秒后重试（${rateLimitRetries}/${RATE_LIMIT_BACKOFF_MS.length}）…`;
                  progress();
                  await delay(waitMs);
                  retryNotice = undefined;
                  progress();
                  continue;
                }
              }
              if (!isCongestion(error)) throw error;
              if (error.status === 503 && (error.retryDelayMs ?? 0) <= MAX_RATE_LIMIT_WAIT_MS && congestionRetries < CONGESTION_BACKOFF_MS.length) {
                const waitMs = error.retryDelayMs ?? CONGESTION_BACKOFF_MS[congestionRetries];
                congestionRetries++;
                retryNotice = `Google 节点拥堵，自动重试中（${congestionRetries}/${CONGESTION_BACKOFF_MS.length}）…`;
                progress();
                await delay(waitMs);
                retryNotice = undefined;
                continue;
              }

              const canSwitch = model === primaryModel && (error.status === 503 || error.retryable === false
                || rateLimitRetries >= RATE_LIMIT_BACKOFF_MS.length);
              const fallback = canSwitch ? await (fallbackCandidate ??= findFallback()) : undefined;
              if (!fallback) {
                if (error.status === 429) blockedModelError = error;
                throw error;
              }
              model = fallback;
              retryNotice = undefined;
              const reason = error.status === 429 ? '主模型配额不可用' : '主模型拥堵';
              fallbackNotice = `${reason}，已自动切换备用模型 ${fallback} 继续精翻`;
              progress();
              if (error.status === 503) continue;

              // 配额不可用时只试一次备选模型，不进入新的短重试。
              try {
                return await send();
              } catch (fallbackError) {
                blockedModelError = fallbackError instanceof GeminiError
                  ? new GeminiError(`${error.message}\n备用模型：${fallbackError.message}`, error.kind, error.status, error)
                  : error;
                throw blockedModelError;
              }
            }
          }
        }
      }

      try {
        for (const repair of [false, true]) {
          try {
            const before = received.length;
            const items = await requestItems(repair);
            const result = alignTranslatedCues(items, chunk.anchors);
            if (!result.needsRetry) return { cues: result.cues, usedFallback: false };
            // 也支持只在结束时返回数组的翻译器。
            if (received.length === before) received.push(...result.cues);
          } catch (error) {
            if (!(error instanceof GeminiError) || repair ||
              !(error.kind === 'output' || (error.kind === 'transient' && !error.status))) throw error;
          }
          flush();
        }
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof GeminiError && (!failure || isCongestion(error))) failure = error;
        if (isCongestion(error)) {
          congestedChunks++;
          if (error.status === 429) rateLimitFailure = error;
        }
      } finally {
        clearTimeout(timer);
      }
      const { cues } = alignTranslatedCues(received, chunk.anchors);
      return { cues: fillUntranslatedGaps(cues, chunk.anchors), usedFallback: true };
    }

    async function processIndex(index: number) {
      signal.throwIfAborted();
      const result = await processChunk(chunks[index]);
      signal.throwIfAborted();
      publishChunk(index, result);
    }

    // 首屏先完成，后续工人按优先级领取分块。降级后只保留一个工人。
    await processIndex(order[0]);
    let cursor = 1;
    async function worker(slot: number) {
      while (slot < concurrency && cursor < order.length) {
        await processIndex(order[cursor++]);
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, total - 1) }, (_, slot) => worker(slot)));

    const cues = splitLongCues(mergeTranslatedCues(job.published), request.anchors);
    if (!cues.some(cue => cue.zh)) {
      throw rateLimitFailure ?? failure ?? new GeminiError('Gemini 返回的字幕未能匹配原文编号，请重试或切换模型。', 'output');
    }
    const notice = [fallbackNotice, (rateLimitFailure ?? failure)?.message].filter(Boolean).join('\n');
    const ready: Extract<PanelState, { status: 'READY' }> = {
      status: 'READY', mode: settings.mode, fallbackChunks, transcript: request.track.transcript,
      ...(congestedChunks > 0 && { congestedChunks }), ...(notice && { notice }),
    };
    if (fallbackChunks === 0) {
      const now = Date.now();
      const track: CachedTrack = {
        id: trackCacheKey(video.videoId, sourceLang, TRANSLATION_TARGET_LANG),
        videoId: video.videoId,
        sourceLang,
        targetLang: TRANSLATION_TARGET_LANG,
        model,
        transcript: request.track.transcript,
        cues,
        videoTitle: video.title, author: video.author, completedAt: now,
        createdAt: now,
        lastAccessAt: now,
        fallbackChunks,
      };
      try {
        await putCache(track, signal);
      } catch {
        ready.cacheWarning = '字幕已生成，但未能写入本地缓存。';
      }
    }
    publish(job, ready, cues);
  }

  function start(request: TranslationRequest, listener?: TranslationListener): {
    snapshot: TranslationSnapshot;
    done?: Promise<void>;
  } {
    const sourceLang = request.track.languageCode;
    const key = trackCacheKey(request.video.videoId, sourceLang, TRANSLATION_TARGET_LANG);
    const active = jobs.get(key);
    if (active) {
      if (listener) active.listeners.set(listener.id, listener.onUpdate);
      return { snapshot: { state: active.state, cues: splitCueSegments(mergeTranslatedCues(active.published), active.anchors) } };
    }

    const chunks = chunkAnchors(request.anchors, request.currentTimeMs, request.durationMs);
    const now = Date.now();
    const { videoId, title, author } = request.video;
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    const job: TranslationJob = {
      controller: new AbortController(), finish,
      item: {
        id: key, videoId, sourceLang, title, author, status: 'queued',
        progressPercent: 0, translatedCues: 0, totalChunks: chunks.length, completedChunks: 0,
        createdAt: now, updatedAt: now,
      },
      state: { status: 'TRANSLATING', completed: 0, total: chunks.length,
        ...(jobs.size && { notice: '排队精翻中 · 退出本页不中断' }) },
      listeners: new Map(listener ? [[listener.id, listener.onUpdate]] : []),
      anchors: request.anchors, published: new Map(),
      async execute() {
        try {
          await run(job, request, chunks, sourceLang);
          if (jobs.get(key) !== job) return;
          tasks.delete(key);
        } catch (error) {
          if (jobs.get(key) !== job) return;
          const message = error instanceof GeminiError ? error.message : '扩展后台处理字幕异常，请刷新视频后重试。';
          retries.set(key, request);
          Object.assign(job.item, { status: 'failed', errorMessage: message, notice: undefined, updatedAt: Date.now() });
          publish(job, { status: 'ERROR', message });
        }
        if (jobs.get(key) !== job) return;
        jobs.delete(key);
        changed(true, job.state.status === 'READY' && !job.state.fromCache);
        finish();
        pump();
      },
    };
    retries.delete(key);
    tasks.delete(key);
    tasks.set(key, job.item);
    jobs.set(key, job);
    changed();
    pump();
    return { snapshot: { state: job.state }, done };
  }

  function attach(videoId: string, sourceLang?: string, listener?: { id: string; onUpdate: (update: TranslationSnapshot, sourceLang: string) => void }) {
    const job = [...jobs.values()].find(({ item }) => item.videoId === videoId &&
      (sourceLang === undefined || item.sourceLang === sourceLang));
    if (!job) return;
    if (listener) job.listeners.set(listener.id, update => listener.onUpdate(update, job.item.sourceLang));
    return {
      sourceLang: job.item.sourceLang, state: job.state,
      cues: splitCueSegments(mergeTranslatedCues(job.published), job.anchors),
    };
  }

  function cancel(videoId: string, sourceLang: string) {
    const key = trackCacheKey(videoId, sourceLang, TRANSLATION_TARGET_LANG);
    const job = jobs.get(key);
    if (!job) return false;
    jobs.delete(key);
    tasks.delete(key);
    publish(job, { status: 'ERROR', message: '已取消精翻。' });
    job.controller.abort();
    job.finish();
    changed();
    pump();
    return true;
  }

  function remove(videoId: string, sourceLang: string) {
    const key = trackCacheKey(videoId, sourceLang, TRANSLATION_TARGET_LANG);
    if (tasks.get(key)?.status !== 'failed') return false;
    tasks.delete(key);
    retries.delete(key);
    changed();
    return true;
  }

  function retry(videoId: string, sourceLang: string) {
    const request = retries.get(trackCacheKey(videoId, sourceLang, TRANSLATION_TARGET_LANG));
    if (request) return start(request);
  }

  function isActive(videoId: string, sourceLang: string) {
    return jobs.has(trackCacheKey(videoId, sourceLang, TRANSLATION_TARGET_LANG));
  }

  return { start, isActive, attach, cancel, retry, remove, restore, list };
}
