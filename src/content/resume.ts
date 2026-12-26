import { TRANSLATION_TARGET_LANG, type BackgroundRequest, type CachedTrack, type RuntimeResult,
  type TranslationSnapshot, type VideoMeta } from '../shared/types';

type Send = <T extends object>(message: BackgroundRequest) => Promise<RuntimeResult<T>>;

export async function resumeVideo(video: VideoMeta, languages: string[], requestId: string, send: Send, current: () => boolean) {
  const { videoId, title, author } = video;
  // 原生 CC 兜底可能选用了非首选语言，先认领，再读取任何旧缓存。
  for (const sourceLang of new Set([languages[0], undefined])) {
    const result = await send<TranslationSnapshot & { sourceLang: string }>({
      type: 'ATTACH_TRANSLATION', videoId, sourceLang, requestId,
    });
    if (!current()) return;
    if (result.ok) return { sourceLang: result.sourceLang, snapshot: result };
  }
  for (const sourceLang of new Set(languages)) {
    const result = await send<{ track: CachedTrack | null }>({
      type: 'GET_CACHED_TRACK', videoId, sourceLang, targetLang: TRANSLATION_TARGET_LANG, videoMeta: { title, author },
    });
    if (!current()) return;
    if (result.ok && result.track?.cues.length) return { sourceLang, track: result.track };
  }
}
