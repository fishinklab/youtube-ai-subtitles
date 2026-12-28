import { mergeOrphanTails } from '../shared/cue-splitter';
import { translationUnits } from '../shared/anchor-splitter';
import { mergeTranslatedCues } from '../shared/aligner';
import { selectPreferredTrack } from '../shared/caption-tracks';
import { parseJson3 } from '../shared/json3-parser';
import { loadWithStyleMigration, saveSettings } from '../shared/settings';
import { cuesToSrt } from '../shared/srt';
import { BRIDGE_NAMESPACE, CACHE_CHANGED_KEY, CACHE_CLEARED_KEY, isCaptionOperation } from '../shared/types';
import type {
  BackgroundRequest, CaptionBridgeRequest, CaptionBridgeResponse, CaptionBridgeResult, CaptionFailure,
  CaptionOperation, PanelState, RuntimeRequest, RuntimeResult, RuntimeUpdate, SubtitleMode, TranslatedCue,
  TranslationSnapshot, VideoMeta,
} from '../shared/types';
import { resumeVideo } from './resume';
import { ControlBar } from './control-bar';
import { Popover } from './popover';
import { capturingAttribute, SubtitleLayer } from './subtitle-layer';
import { DEFAULT_PREFERENCES, safeSrtFilename, updatePreferences } from './subtitle-lookup';
import type { SubtitlePreferences } from './subtitle-lookup';

type PreferenceKey = keyof SubtitlePreferences;
const preferenceKeys = Object.keys(DEFAULT_PREFERENCES) as PreferenceKey[];

let videoId: string | null = null;
let navigation = new AbortController();
let player: HTMLElement | null = null;
let state: PanelState = { status: 'IDLE' };
let videoMeta: VideoMeta | undefined;
let request: { id: string; sourceLang: string } | undefined;
let cues: TranslatedCue[] = [];
let forceRetry = false;
let cacheRevision = 0;
let readyLanguage: string | undefined;
let attaching: { id: string; updates: RuntimeUpdate[] } | undefined;
let workerCheck: number | undefined;
let preferences = DEFAULT_PREFERENCES;
let pendingPreferences: Partial<SubtitlePreferences> = {};
let saveTimer: number | undefined;
let temporaryMode: SubtitleMode | undefined;
let lastTranslatedMode: Exclude<SubtitleMode, 'native'> = 'bilingual';

const layer = new SubtitleLayer(bottomOffsetRatio => applyLocalPreferences({ bottomOffsetRatio }));
const control = new ControlBar(onControlClick, () => void startTranslation(forceRetry));
const menu = new Popover({ update: applyLocalPreferences, exportSrt, retranslate: () => void startTranslation(true) });

function readVideoId(): string | null {
  if (location.pathname === '/watch') return new URLSearchParams(location.search).get('v');
  return /^\/(?:shorts|live)\/([^/]+)/.exec(location.pathname)?.[1] ?? null;
}

// injected.js 已由 MV3 清单在 document_start 加载到 MAIN 世界。
function bridge(operation: CaptionOperation, signal: AbortSignal): Promise<CaptionBridgeResult> {
  return new Promise((resolve) => {
    const requestId = crypto.randomUUID();
    const request: CaptionBridgeRequest = { namespace: BRIDGE_NAMESPACE, direction: 'request', requestId, operation };
    function finish(result: CaptionBridgeResult) {
      window.clearTimeout(timer);
      window.removeEventListener('message', onResponse);
      signal.removeEventListener('abort', onAbort);
      resolve(result);
    }
    function onAbort() { finish({ status: 'VIDEO_CHANGED' }); }
    function onResponse(event: MessageEvent<Partial<CaptionBridgeResponse> | null>) {
      if (event.source !== window || event.origin !== location.origin) return;
      const data = event.data;
      if (data?.namespace === BRIDGE_NAMESPACE && data.direction === 'response'
        && data.requestId === requestId && data.result) finish(data.result);
    }
    const timer = window.setTimeout(() => finish({ status: 'BRIDGE_TIMEOUT' }), operation === 'GET_NATIVE_CAPTIONS' ? 17_000 : 10_000);
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    window.addEventListener('message', onResponse);
    window.postMessage(request, location.origin);
  });
}

async function send<T extends object>(message: BackgroundRequest): Promise<RuntimeResult<T>> {
  try {
    return await chrome.runtime.sendMessage<BackgroundRequest, RuntimeResult<T>>(message)
      ?? { ok: false, message: '扩展后台未响应，请稍后重试。' };
  } catch {
    return { ok: false, message: '无法连接扩展后台，请刷新页面后重试。' };
  }
}

function setMenu(open: boolean, restoreFocus = false): void {
  menu.setOpen(open);
  control.setExpanded(open);
  if (restoreFocus) control.focus();
}

function renderState(next: PanelState): void {
  state = next;
  window.clearTimeout(workerCheck);
  // MV3 后台可能在长请求期间被回收，此时没有最终推送。
  if (next.status === 'TRANSLATING' && request && videoId) {
    const job = request;
    const id = videoId;
    const check = async () => {
      const result = await send({ type: 'CHECK_TRANSLATION', videoId: id, sourceLang: job.sourceLang });
      if (request !== job || videoId !== id || state.status !== 'TRANSLATING') return;
      if (!result.ok) return acceptSnapshot({ state: { status: 'ERROR', message: result.message } });
      window.clearTimeout(workerCheck);
      workerCheck = window.setTimeout(check, 20_000);
    };
    workerCheck = window.setTimeout(check, 20_000);
  }
  if (next.status !== 'READY' && !(next.status === 'TRANSLATING' && cues.length)) setMenu(false);
  control.setState(next);
  control.setExpanded(menu.open);
  // 增量可能乱序到达，保留未合并的条目，等邻居到齐后再决定并向哪边。
  layer.setCues(next.status === 'TRANSLATING' ? mergeOrphanTails(cues) : cues);
  layer.setState(next);
  if (next.status === 'READY' || next.status === 'TRANSLATING') menu.setResult(next);
}

function renderPreferences(): void {
  const mode = temporaryMode ?? preferences.mode;
  if (mode !== 'native') lastTranslatedMode = mode;
  const applied = { ...preferences, mode };
  layer.setPreferences(applied);
  menu.setPreferences(applied);
}

function flushPreferences(): void {
  window.clearTimeout(saveTimer);
  if (!Object.keys(pendingPreferences).length) return;
  const updates = pendingPreferences;
  pendingPreferences = {};
  void saveSettings(updates).catch(() => {
    // 页面已即时应用设置。扩展重载时写入可能中断。
  });
}

function applyLocalPreferences(patch: Partial<SubtitlePreferences>): void {
  if (patch.mode) temporaryMode = undefined;
  preferences = updatePreferences(preferences, patch);
  Object.assign(pendingPreferences, patch);
  renderPreferences();
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(flushPreferences, 240);
}

async function detectVideo(id: string, signal: AbortSignal, retries = 8): Promise<void> {
  const revision = cacheRevision;
  const result = await bridge('GET_VIDEO', signal);
  if (signal.aborted || readVideoId() !== id || state.status !== 'IDLE') return;
  if (result.status === 'PLAYER_NOT_READY' && retries > 0) {
    window.setTimeout(() => {
      if (!signal.aborted && state.status === 'IDLE') void detectVideo(id, signal, retries - 1);
    }, 650);
    return;
  }
  if (result.status !== 'OK' || result.video.videoId !== id || !('tracks' in result)) return;
  videoMeta = result.video;

  const preferred = selectPreferredTrack(result.tracks);
  const languages = preferred ? [preferred.languageCode, ...result.tracks.map(track => track.languageCode)] : [];
  const pending = { id: crypto.randomUUID(), updates: [] as RuntimeUpdate[] };
  attaching = pending;
  const current = () => !signal.aborted && readVideoId() === id && state.status === 'IDLE' && attaching === pending;
  const resume = await resumeVideo(result.video, languages, pending.id, send, current);
  if (!current()) return;
  attaching = undefined;
  if (resume?.snapshot) {
    request = { id: pending.id, sourceLang: resume.sourceLang };
    acceptSnapshot(resume.snapshot);
    // 认领回包与首条推送可能交错，顺序补放，避免丢失最终状态。
    for (const update of pending.updates) {
      if (request?.id === pending.id && update.sourceLang === resume.sourceLang) acceptSnapshot(update);
    }
  } else if (revision !== cacheRevision) {
    void detectVideo(id, signal);
  } else if (resume?.track) {
    const { track } = resume;
    readyLanguage = resume.sourceLang;
    acceptSnapshot({
      state: { status: 'READY', mode: preferences.mode, fromCache: true, fallbackChunks: track.fallbackChunks, transcript: track.transcript },
      cues: track.cues,
    });
  } else if (!preferred) renderState({ status: 'NO_CAPTIONS' });
}

function syncPlayer(): void {
  const id = readVideoId();
  if (id !== videoId) {
    navigation.abort();
    attaching = undefined;
    readyLanguage = undefined;
    navigation = new AbortController();
    videoId = id;
    request = undefined;
    cues = [];
    videoMeta = undefined;
    temporaryMode = undefined;
    forceRetry = false;
    control.hideNotice();
    renderPreferences();
    renderState({ status: 'IDLE' });
    if (id) void detectVideo(id, navigation.signal);
  }
  const current = id ? document.getElementById('movie_player') : null;
  if (player !== current) {
    player = current;
    setMenu(false);
  }
  control.attach(player);
  layer.attach(player);
  menu.attach(player);
}

function captionError(result: CaptionFailure): string {
  switch (result.status) {
    case 'BRIDGE_TIMEOUT': return '字幕提取超时，页面脚本未响应，请刷新视频后重试。';
    case 'BRIDGE_ERROR': return '字幕提取出错，无法解析播放器数据，请刷新视频后重试。';
    case 'EMPTY_BODY': return 'YouTube 字幕接口 timedtext 返回空内容（HTTP 200），请稍后重试。';
    case 'TRANSCRIPT_FAILED': return (result.empty ? 'YouTube 字幕接口 timedtext 返回空内容（HTTP 200）' : '未读到原生 CC')
      + (result.httpStatus ? `，转写文稿不可用（HTTP ${result.httpStatus}）。` : '，转写文稿请求超时或网络异常。');
    case 'NO_CAPTIONS': return 'YouTube 未提供可用字幕轨，请检查 CC 后重试。';
    case 'PLAYER_NOT_READY': return 'YouTube 播放器仍在加载，请稍后重试。';
    case 'NATIVE_CAPTIONS_REQUIRED': return '未能读取 YouTube 原生字幕。请在播放器开启 CC 后重试。';
    case 'INVALID_JSON3': return 'YouTube 返回的字幕格式无法读取，请重试。';
    case 'FETCH_FAILED': return result.httpStatus
      ? `YouTube 字幕接口 timedtext 请求失败（HTTP ${result.httpStatus}），请重试。` : '读取 YouTube 原生字幕超时或失败，请重试。';
    default: return '视频已切换，请在当前视频重试。';
  }
}

async function captureNativeCaptions(signal: AbortSignal): Promise<CaptionBridgeResult> {
  const owner = player;
  const capturingVideo = videoId;
  const cc = owner?.querySelector<HTMLButtonElement>('.ytp-subtitles-button');
  if (!owner || !cc || cc.disabled || cc.getAttribute('aria-disabled') === 'true') {
    return bridge('GET_NATIVE_CAPTIONS', signal);
  }
  if (cc.getAttribute('aria-pressed') === 'true') return bridge('GET_NATIVE_CAPTIONS', signal);
  owner.setAttribute(capturingAttribute, '1');
  let manuallyChanged = false;
  const onClick = (event: MouseEvent) => {
    if (event.isTrusted && event.target instanceof Element && event.target.closest('.ytp-subtitles-button')) {
      manuallyChanged = true;
      owner.removeAttribute(capturingAttribute);
    }
  };
  const restore = () => {
    owner.removeEventListener('click', onClick, true);
    if (manuallyChanged || !owner.hasAttribute(capturingAttribute)) return;
    const button = cc.isConnected ? cc : readVideoId() === capturingVideo
      ? owner.querySelector<HTMLButtonElement>('.ytp-subtitles-button') : null;
    if (button?.getAttribute('aria-pressed') === 'true') button.click();
    owner.removeAttribute(capturingAttribute);
  };
  owner.addEventListener('click', onClick, true);
  signal.addEventListener('abort', restore, { once: true });
  try {
    cc.click();
    return await bridge('GET_NATIVE_CAPTIONS', signal);
  } finally {
    signal.removeEventListener('abort', restore);
    restore();
  }
}

function acceptSnapshot(snapshot: TranslationSnapshot): void {
  if (snapshot.state.status === 'ERROR' && snapshot.state.message === '已取消精翻。') {
    forceRetry = false;
    snapshot = { state: { status: 'IDLE' } };
  }
  if (snapshot.state.status === 'READY' && request) readyLanguage = request.sourceLang;
  const next = snapshot.state.status === 'ERROR'
    ? { ...snapshot.state, message: '字幕精翻 · ' + snapshot.state.message } : snapshot.state;
  if (next.status === 'TRANSLATING') {
    if (snapshot.cues?.length) cues = mergeTranslatedCues(new Map([[0, cues], [1, snapshot.cues]]));
    if (state.status === 'TRANSLATING' && state.completed > next.completed) return renderState(state);
  } else {
    request = undefined;
    cues = next.status === 'READY' ? snapshot.cues ?? [] : [];
  }
  renderState(next);
}

async function startTranslation(force: boolean): Promise<void> {
  syncPlayer();
  const { status } = state;
  const id = videoId;
  if (!id || status === 'EXTRACTING' || status === 'TRANSLATING') return;
  if (status === 'READY' && !force) return;
  const signal = navigation.signal;
  const isCurrent = () => !signal.aborted && readVideoId() === id;
  const currentTimeMs = layer.timeMs;
  attaching = undefined;
  forceRetry = force;
  cues = [];
  renderState({ status: 'EXTRACTING' });
  let result = await bridge('GET_CAPTIONS', signal);
  if (!isCurrent()) return;
  if (result.status === 'NATIVE_CAPTIONS_REQUIRED') result = await captureNativeCaptions(signal);
  if (!isCurrent()) return;
  if (result.status !== 'OK') return renderState({ status: 'ERROR', message: captionError(result) });
  if (!('json3' in result) || result.video.videoId !== id) {
    return renderState({ status: 'ERROR', message: '未能读取当前视频的原生字幕，请重试。' });
  }
  const anchors = translationUnits(parseJson3(result.json3), layer.durationMs);
  if (!anchors.length) return renderState({ status: 'ERROR', message: 'YouTube 字幕解析失败，未找到有效的时间和文字。' });
  videoMeta = result.video;
  const requestId = crypto.randomUUID();
  request = { id: requestId, sourceLang: result.track.languageCode };
  const response = await send<TranslationSnapshot>({
    type: 'TRANSLATE', video: result.video, track: result.track, anchors, currentTimeMs, durationMs: layer.durationMs, force, requestId,
  });
  if (!isCurrent() || request?.id !== requestId) return;
  acceptSnapshot(response.ok ? response : { state: { status: 'ERROR', message: response.message } });
}

function onControlClick(): void {
  switch (state.status) {
    case 'TRANSLATING':
    case 'READY':
      if (cues.length) setMenu(!menu.open, menu.open);
      break;
    case 'NO_CAPTIONS':
    case 'ERROR': control.showNotice(state); break;
    case 'IDLE': void startTranslation(false); break;
  }
}

function exportSrt(): void {
  const mode = temporaryMode ?? preferences.mode;
  if (!cues.length || mode === 'native') return;
  const srt = cuesToSrt(cues, mode, { chineseFirst: preferences.chineseFirst, bom: true });
  const link = document.createElement('a');
  link.download = safeSrtFilename(videoMeta?.title ?? videoId ?? '');
  link.href = URL.createObjectURL(new Blob([srt], { type: 'application/x-subrip;charset=utf-8' }));
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(link.href), 30_000);
}

chrome.runtime.onMessage.addListener((message: RuntimeRequest | RuntimeUpdate | null, sender, reply) => {
  if (sender.id !== chrome.runtime.id || !message) return;
  if (message.type === 'TRANSLATION_UPDATE') {
    if (attaching && message.requestId === attaching.id && message.videoId === videoId) {
      attaching.updates.push(message);
      return;
    }
    if (request && message.requestId === request.id && message.sourceLang === request.sourceLang
      && message.videoId === videoId && readVideoId() === videoId) acceptSnapshot(message);
    return;
  }
  if (isCaptionOperation(message.type)) {
    void bridge(message.type, navigation.signal).then(reply);
    return true;
  }
});

const updatedSettings = new Set<PreferenceKey>();
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  const patch: Partial<SubtitlePreferences> = {};
  for (const key of preferenceKeys) {
    if (changes[key]) {
      updatedSettings.add(key);
      if (Object.hasOwn(pendingPreferences, key)) continue;
      Object.assign(patch, { [key]: changes[key].newValue ?? DEFAULT_PREFERENCES[key] });
    }
  }
  if (Object.keys(patch).length) {
    if (patch.mode !== undefined && patch.mode !== preferences.mode) temporaryMode = undefined;
    preferences = updatePreferences(preferences, patch);
    renderPreferences();
  }
  const deleted = changes[CACHE_CHANGED_KEY]?.newValue as { videoId: string; sourceLang: string } | undefined;
  if (changes[CACHE_CLEARED_KEY] || (deleted?.videoId === videoId && (state.status !== 'READY' || deleted.sourceLang === readyLanguage))) {
    cacheRevision++;
    if (state.status === 'READY') {
      cues = [];
      renderState({ status: 'IDLE' });
    }
  }
});
void loadWithStyleMigration(DEFAULT_PREFERENCES).then((stored) => {
  const patch: Partial<SubtitlePreferences> = {};
  for (const key of preferenceKeys) {
    if (!updatedSettings.has(key) && !Object.hasOwn(pendingPreferences, key)) {
      Object.assign(patch, { [key]: stored[key] });
    }
  }
  preferences = updatePreferences(preferences, patch);
  renderPreferences();
}).catch(() => {});
window.addEventListener('pagehide', flushPreferences);

window.addEventListener('pointerdown', (event) => {
  const path = event.composedPath();
  if (path.includes(control.host)) return;
  control.hideNotice();
  if (menu.open && !path.includes(menu.host)) setMenu(false);
}, true);

window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && menu.open) {
    event.preventDefault();
    event.stopImmediatePropagation();
    setMenu(false, true);
    return;
  }
  if (!readVideoId() || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
    || event.isComposing || event.code !== 'KeyT') return;
  if (event.composedPath().some((node) => node instanceof HTMLElement
    && (node.isContentEditable || node.matches('input,textarea,select,[role="textbox"]')))) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  if (event.repeat) return;
  syncPlayer();
  if (state.status === 'READY' || (state.status === 'TRANSLATING' && cues.length)) {
    temporaryMode = (temporaryMode ?? preferences.mode) === 'native' ? lastTranslatedMode : 'native';
    renderPreferences();
  } else if (state.status === 'NO_CAPTIONS') {
    control.showNotice(state);
  } else {
    void startTranslation(forceRetry);
  }
}, true);

let mountFrame: number | undefined;
const mountObserver = new MutationObserver(() => {
  if (mountFrame !== undefined) return;
  mountFrame = window.requestAnimationFrame(() => {
    mountFrame = undefined;
    syncPlayer();
  });
});
mountObserver.observe(document.documentElement, { childList: true, subtree: true });
document.addEventListener('yt-navigate-finish', syncPlayer);
document.addEventListener('fullscreenchange', syncPlayer);
window.addEventListener('popstate', syncPlayer);
const navigationApi = (window as Window & { navigation?: EventTarget }).navigation;
navigationApi?.addEventListener('currententrychange', syncPlayer);
renderPreferences();
syncPlayer();
