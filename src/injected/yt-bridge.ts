import { decodeTimedText, originalCaptionUrl } from './timedtext';
import { PANEL_ID, transcriptJson3, transcriptParams } from './transcript';
import { selectPreferredTrack } from '../shared/caption-tracks';
import { isJson3Document, parseJson3 } from '../shared/json3-parser';
import { BRIDGE_NAMESPACE, isCaptionOperation } from '../shared/types';
import type {
  CaptionBridgeRequest,
  CaptionBridgeResponse,
  CaptionBridgeResult,
  CaptionOperation, CaptionFailure,
  Json3Document,
} from '../shared/types';
import { readPlayerResponse, trackInfo, youtubeUrl } from './player-response';
import type { PlayerCaptionTrack, PlayerSnapshot } from './player-response';

type PlayerWindow = Window & { ytInitialPlayerResponse?: unknown; ytInitialData?: unknown;
  ytcfg?: { get: (key: string) => { client?: { clientVersion?: string } } | undefined } };
type PlayerElement = HTMLElement & { getPlayerResponse?: () => unknown };

const endpoint = { player: '/youtubei/v1/player', captions: '/api/timedtext' };
const nativeFetch = window.fetch;
const players = new Map<string, PlayerSnapshot>();
const subtitles = new Map<string, Json3Document>();
const originals = new Map<string, string>();
const failures = new Map<string, CaptionFailure>();

function recordResponse(url: URL, status: number, body: unknown): void {
  const key = observedTrackKey(url);
  if (key && (status < 200 || status >= 300)) {
    remember(failures, key, { status: 'FETCH_FAILED', httpStatus: status }, 8);
    return;
  }
  if (typeof body === 'string') {
    if (key && !body.trim()) return remember(failures, key, { status: 'EMPTY_BODY' }, 8);
    try { body = key ? decodeTimedText(body) : JSON.parse(body); } catch { body = null; }
  }
  if (key && !isJson3Document(body)) return remember(failures, key, { status: 'INVALID_JSON3' }, 8);
  if (key) failures.delete(key);
  observe(url, body);
}

function currentVideoId(): string | null {
  if (location.pathname === '/watch') return new URLSearchParams(location.search).get('v');
  return /^\/(?:shorts|live)\/([^/]+)/.exec(location.pathname)?.[1] ?? null;
}

function remember<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) {
    const oldest = map.keys().next();
    if (!oldest.done) map.delete(oldest.value);
  }
}

function refreshPlayer(videoId: string): PlayerSnapshot | undefined {
  const player = document.getElementById('movie_player') as PlayerElement | null;
  let current: PlayerSnapshot | undefined;
  try {
    const snapshot = readPlayerResponse(player?.getPlayerResponse?.());
    if (snapshot?.video.videoId === videoId) {
      if (snapshot.tracks.length) return snapshot;
      current = snapshot;
    }
  } catch {
    // 播放器可能正在切页。
  }

  const response = readPlayerResponse((window as PlayerWindow).ytInitialPlayerResponse);
  const observed = players.get(videoId);
  if (observed?.tracks.length) return observed;
  if (response?.video.videoId === videoId) return response;
  return current ?? observed;
}

function trackKey(videoId: string, languageCode: string, kind: string, name: string): string {
  return JSON.stringify([videoId, languageCode, kind, name]);
}

function observedTrackKey(url: URL): string | undefined {
  const params = url.searchParams;
  const videoId = params.get('v');
  const lang = params.get('lang');
  const format = params.get('fmt');
  if (!videoId || !lang || params.has('tlang') || (format && !['json3', 'srv3', 'xml', 'srv1', 'srv2'].includes(format))) return;
  return trackKey(videoId, lang, params.get('kind') === 'asr' ? 'asr' : 'manual', params.get('name') ?? '');
}

// 只保存同源播放器已使用的地址，用户点击精翻后再取原轨。
function watchRequest(url: URL | undefined): boolean {
  if (url?.pathname === endpoint.captions) {
    const original = originalCaptionUrl(url);
    const key = original && observedTrackKey(original);
    if (key && original) remember(originals, key, original.href, 8);
  }
  return shouldObserve(url);
}

function shouldObserve(url: URL | undefined): boolean {
  return url?.pathname === endpoint.player || (url?.pathname === endpoint.captions && !!observedTrackKey(url));
}

function observe(url: URL, payload: unknown): void {
  if (url.pathname === endpoint.player) {
    const snapshot = readPlayerResponse(payload);
    if (snapshot) remember(players, snapshot.video.videoId, snapshot, 4);
    return;
  }

  const key = observedTrackKey(url);
  if (key && isJson3Document(payload)) remember(subtitles, key, payload, 8);
}

window.fetch = function (this: Window, ...args: Parameters<typeof fetch>): ReturnType<typeof fetch> {
  const pending = Reflect.apply(nativeFetch, this, args) as ReturnType<typeof fetch>;
  const [input] = args;
  const url = youtubeUrl(input instanceof Request ? input.url : input);
  if (watchRequest(url)) {
    void pending.then(async (response) => {
      const finalUrl = response.url && youtubeUrl(response.url);
      if (finalUrl && shouldObserve(finalUrl)) {
        recordResponse(finalUrl, response.status, await response.clone().text());
      }
    }).catch(() => {
      // 忽略观察失败，原始响应仍由播放器处理。
    });
  }
  return pending;
};

const nativeOpen = XMLHttpRequest.prototype.open;
const nativeSend = XMLHttpRequest.prototype.send;
const observedRequests = new WeakSet<XMLHttpRequest>();

XMLHttpRequest.prototype.open = function (this: XMLHttpRequest, ...args: [string, string | URL, ...unknown[]]): void {
  Reflect.apply(nativeOpen, this, args);
  const url = youtubeUrl(args[1]);
  if (watchRequest(url)) observedRequests.add(this);
  else observedRequests.delete(this);
};

XMLHttpRequest.prototype.send = function (this: XMLHttpRequest, ...args: Parameters<XMLHttpRequest['send']>): void {
  if (!observedRequests.has(this)) {
    Reflect.apply(nativeSend, this, args);
    return;
  }

  const onLoadEnd = () => {
    if (!this.responseURL) return;
    const url = youtubeUrl(this.responseURL);
    if (!url || !shouldObserve(url)) return;

    try {
      const status = this.status;
      if (this.responseType === 'arraybuffer') recordResponse(url, status, new TextDecoder().decode(this.response));
      if (this.responseType === 'blob') {
        void (this.response as Blob).text().then(text => recordResponse(url, status, text)).catch(() => {});
      }
      if (this.responseType === 'document' && this.responseXML) {
        recordResponse(url, status, new XMLSerializer().serializeToString(this.responseXML));
      }
      if (this.responseType === 'json') recordResponse(url, this.status, this.response);
      if (this.responseType === '' || this.responseType === 'text') recordResponse(url, this.status, this.responseText);
    } catch {
      // 页面有时使用非 JSON 字幕格式。
    }
  };

  this.addEventListener('loadend', onLoadEnd, { once: true });
  try {
    Reflect.apply(nativeSend, this, args);
  } catch (error) {
    this.removeEventListener('loadend', onLoadEnd);
    throw error;
  }
};

async function readCaptions(track: PlayerCaptionTrack, video: PlayerSnapshot['video']): Promise<CaptionBridgeResult> {
  const key = trackKey(video.videoId, track.languageCode, track.kind, track.sourceName);
  const observed = subtitles.get(key);
  if (observed && parseJson3(observed).length) {
    return { status: 'OK', video, track: trackInfo(track), json3: observed };
  }
  const original = originals.get(key);
  const address = original ?? track.json3Url;
  if (!original && failures.has(key)) return { status: 'NATIVE_CAPTIONS_REQUIRED' };
  if (!address) return { status: 'NATIVE_CAPTIONS_REQUIRED' };
  try {
    const response = await nativeFetch.call(window, address, {
      credentials: 'same-origin', redirect: 'error', signal: AbortSignal.timeout(6000),
    });
    if (!response.ok) return { status: 'FETCH_FAILED', httpStatus: response.status };
    const body = await response.text();
    if (!body.trim()) {
      remember(failures, key, { status: 'EMPTY_BODY' }, 8);
      return { status: 'NATIVE_CAPTIONS_REQUIRED' };
    }
    let json3: unknown;
    try { json3 = decodeTimedText(body); } catch { return { status: 'INVALID_JSON3' }; }
    if (!isJson3Document(json3) || !parseJson3(json3).length) return { status: 'INVALID_JSON3' };
    remember(subtitles, key, json3, 8);
    return { status: 'OK', video, track: trackInfo(track), json3 };
  } catch {
    return { status: 'FETCH_FAILED' };
  }
}

async function readTranscript(
  { video }: PlayerSnapshot, preferred: PlayerCaptionTrack, failure: CaptionFailure,
): Promise<CaptionBridgeResult> {
  const page = window as PlayerWindow;
  const watch = document.querySelector('ytd-watch-flexy') as (Element & { data?: unknown }) | null;
  const params = transcriptParams(watch?.data, video.videoId) ?? transcriptParams(page.ytInitialData, video.videoId);
  const clientVersion = page.ytcfg?.get('INNERTUBE_CONTEXT')?.client?.clientVersion;
  if (!params || !clientVersion) return failure;
  const empty = failure.status === 'EMPTY_BODY';
  try {
    const response = await nativeFetch.call(window, '/youtubei/v1/get_panel?prettyPrint=false', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(6000),
      headers: { 'Content-Type': 'application/json', 'X-YouTube-Client-Name': '1', 'X-YouTube-Client-Version': clientVersion },
      body: JSON.stringify({
        context: { client: { clientName: 'WEB', clientVersion, hl: preferred.languageCode } },
        panelId: PANEL_ID, params,
      }),
    });
    if (response.ok) {
      const duration = document.querySelector<HTMLVideoElement>('#movie_player video')?.duration ?? NaN;
      const json3 = transcriptJson3(await response.json(), video.videoId, duration);
      if (json3 && parseJson3(json3).length) {
        return { status: 'OK', video, track: { ...trackInfo(preferred), transcript: true }, json3 };
      }
    }
    return { status: 'TRANSCRIPT_FAILED', httpStatus: response.status, empty };
  } catch {
    return { status: 'TRANSCRIPT_FAILED', empty };
  }
}

async function waitForNativeCaptions(snapshot: PlayerSnapshot, preferred: PlayerCaptionTrack): Promise<CaptionBridgeResult> {
  const { video, tracks } = snapshot;
  const key = trackKey(video.videoId, preferred.languageCode, preferred.kind, preferred.sourceName);
  const deadline = performance.now() + (failures.has(key) ? 1500 : 3000);
  const orderedTracks = [preferred, ...tracks.filter(track =>
    track !== preferred && track.languageCode.split('-')[0] === preferred.languageCode.split('-')[0])];
  do {
    if (currentVideoId() !== video.videoId) return { status: 'VIDEO_CHANGED' };
    for (const track of orderedTracks) {
      const json3 = subtitles.get(trackKey(video.videoId, track.languageCode, track.kind, track.sourceName));
      if (json3 && parseJson3(json3).length) return { status: 'OK', video, track: trackInfo(track), json3 };
    }

    if (originals.has(key)) break;
    await new Promise<void>((resolve) => window.setTimeout(resolve, 100));
  } while (performance.now() < deadline);
  const direct = await readCaptions(preferred, video);
  if (direct.status === 'OK') return direct;
  const fallback = await readTranscript(snapshot, preferred, failures.get(key) ?? direct);
  // 面板请求期间到达的原生响应优先。
  const late = subtitles.get(key);
  return late && parseJson3(late).length ? { status: 'OK', video, track: trackInfo(preferred), json3: late } : fallback;
}

async function handleRequest(operation: CaptionOperation): Promise<CaptionBridgeResult> {
  const videoId = currentVideoId();
  const snapshot = videoId && refreshPlayer(videoId);
  if (!snapshot) return { status: 'PLAYER_NOT_READY' };

  const { video, tracks } = snapshot;
  if (operation === 'GET_VIDEO') return { status: 'OK', video, tracks: tracks.map(trackInfo) };

  const track = selectPreferredTrack(tracks);
  if (!track) return { status: 'NO_CAPTIONS' };

  // 先让播放器携带完整参数取字幕。只有未观察到原生请求时才尝试基础地址。
  const cached = subtitles.get(trackKey(videoId, track.languageCode, track.kind, track.sourceName));
  if (operation === 'GET_CAPTIONS' && (!cached || !parseJson3(cached).length)) {
    return { status: 'NATIVE_CAPTIONS_REQUIRED' };
  }
  const result = operation === 'GET_NATIVE_CAPTIONS'
    ? await waitForNativeCaptions(snapshot, track) : await readCaptions(track, video);
  return currentVideoId() === videoId ? result : { status: 'VIDEO_CHANGED' };
}

document.addEventListener('yt-navigate-finish', () => {
  const videoId = currentVideoId();
  if (!videoId) return;
  const snapshot = refreshPlayer(videoId);
  if (snapshot) remember(players, videoId, snapshot, 4);
});

window.addEventListener('message', (event: MessageEvent<Partial<CaptionBridgeRequest> | null>) => {
  if (event.source !== window || event.origin !== location.origin) return;

  const message = event.data;
  if (message?.namespace !== BRIDGE_NAMESPACE || message.direction !== 'request'
    || typeof message.requestId !== 'string' || !message.requestId || message.requestId.length > 128
    || !isCaptionOperation(message.operation)) return;

  const { requestId, operation } = message;
  void handleRequest(operation).catch((): CaptionFailure => ({ status: 'BRIDGE_ERROR' })).then((result) => {
    const response: CaptionBridgeResponse = { namespace: BRIDGE_NAMESPACE, direction: 'response', requestId, result };
    window.postMessage(response, location.origin);
  });
});
