import { isRecord } from '../shared/json3-parser';
import type { CaptionTrackInfo, VideoMeta } from '../shared/types';

export interface PlayerCaptionTrack extends CaptionTrackInfo {
  json3Url?: string;
  sourceName: string;
}

export interface PlayerSnapshot {
  video: VideoMeta;
  tracks: PlayerCaptionTrack[];
}

export function youtubeUrl(value: string | URL): URL | undefined {
  try {
    const url = new URL(value, location.href);
    if (url.origin === location.origin && !url.username && !url.password) return url;
  } catch {
    // 页面可能向 fetch 或 XHR 传入无法解析的地址。
  }
}

function json3Url(value: unknown, videoId: string): string | undefined {
  if (typeof value !== 'string') return;
  const url = youtubeUrl(value);
  if (url?.pathname !== '/api/timedtext' || url.searchParams.get('v') !== videoId) return;

  // 保留播放器给出的签名和编码，仅补格式。地址只在 MAIN 世界使用。
  if (url.searchParams.has('fmt')) return url.searchParams.get('fmt') === 'json3' ? url.href : undefined;
  url.hash = '';
  return url.href + '&fmt=json3';
}

function defaultCaptionIndex(renderer: Record<string, unknown>): unknown {
  if (!Array.isArray(renderer.audioTracks)) return;
  const defaultAudioIndex = typeof renderer.defaultAudioTrackIndex === 'number'
    ? renderer.defaultAudioTrackIndex
    : 0;
  const audioTrack: unknown = renderer.audioTracks[defaultAudioIndex];
  if (!isRecord(audioTrack)) return;
  const captionIndices: unknown = audioTrack.captionTrackIndices;
  return audioTrack.defaultCaptionTrackIndex ?? (Array.isArray(captionIndices) ? captionIndices[0] : undefined);
}

function trackName(name: unknown, fallback: string): string {
  if (!isRecord(name)) return fallback;
  if (typeof name.simpleText === 'string') return name.simpleText;
  if (!Array.isArray(name.runs)) return fallback;
  return name.runs.map((run: unknown) => isRecord(run) && typeof run.text === 'string' ? run.text : '').join('') || fallback;
}

export function readPlayerResponse(value: unknown): PlayerSnapshot | undefined {
  if (!isRecord(value) || !isRecord(value.videoDetails)) return;
  const details = value.videoDetails;
  const { videoId } = details;
  if (typeof videoId !== 'string' || !videoId) return;

  const video: VideoMeta = {
    videoId,
    title: typeof details.title === 'string' ? details.title : '',
    author: typeof details.author === 'string' ? details.author : '',
    shortDescription: typeof details.shortDescription === 'string'
      ? Array.from(details.shortDescription).slice(0, 500).join('')
      : '',
  };

  const renderer = isRecord(value.captions) ? value.captions.playerCaptionsTracklistRenderer : undefined;
  if (!isRecord(renderer) || !Array.isArray(renderer.captionTracks)) return { video, tracks: [] };

  const defaultIndex = defaultCaptionIndex(renderer);
  const tracks = renderer.captionTracks.flatMap((track: unknown, index): PlayerCaptionTrack[] => {
    if (!isRecord(track) || typeof track.languageCode !== 'string' || !track.languageCode) return [];
    const { languageCode } = track;
    const sourceUrl = typeof track.baseUrl === 'string' ? youtubeUrl(track.baseUrl) : undefined;
    return [{
      id: typeof track.vssId === 'string' && track.vssId ? track.vssId : `${languageCode}:${index}`,
      languageCode,
      name: trackName(track.name, languageCode),
      kind: track.kind === 'asr' ? 'asr' : 'manual',
      isDefault: track.isDefault === true || index === defaultIndex,
      sourceName: sourceUrl?.searchParams.get('name') ?? '',
      json3Url: json3Url(track.baseUrl, videoId),
    }];
  });
  return { video, tracks };
}

export function trackInfo({ id, languageCode, name, kind, isDefault }: PlayerCaptionTrack): CaptionTrackInfo {
  return { id, languageCode, name, kind, isDefault };
}
