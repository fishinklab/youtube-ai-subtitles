export interface CaptionAnchor {
  fixed?: boolean;
  id: number;
  startMs: number;
  endMs: number;
  text: string;
}

export interface CaptionChunk {
  index: number;
  anchors: CaptionAnchor[];
  contextBefore: CaptionAnchor[];
  contextAfter: CaptionAnchor[];
  startMs: number;
  endMs: number;
}

export interface TranslatedCue {
  fixed?: boolean;
  startId: number;
  endId: number;
  startMs: number;
  endMs: number;
  en: string;
  zh: string;
}

export interface VideoMeta {
  videoId: string;
  title: string;
  author: string;
  shortDescription: string;
}

export interface CaptionTrackInfo {
  id: string;
  languageCode: string;
  name: string;
  kind: 'manual' | 'asr';
  isDefault: boolean;
  transcript?: boolean;
}

export type SubtitleMode = 'bilingual' | 'chinese' | 'english' | 'native';

export interface UserSettings {
  apiKey: string;
  model: string;
  customModel?: string;
  mode: SubtitleMode;
  fontScale: number;
  bottomOffsetRatio: number;
  backgroundOpacity: number;
  chineseFirst: boolean;
}

export interface ModelOption {
  id: string;
  displayName: string;
}

export interface GeminiConnection {
  model: string;
  fallbackFrom?: string;
  availableModels: ModelOption[];
}

export const TASK_CENTER_STORAGE_KEY = 'yt_ai_subtitles_tasks_v1';

export interface TaskItem {
  id: string;
  videoId: string;
  sourceLang: string;
  title: string;
  author: string;
  status: 'queued' | 'running' | 'failed';
  progressPercent: number;
  translatedCues: number;
  totalChunks: number;
  completedChunks: number;
  notice?: string;
  errorMessage?: string;
  updatedAt: number;
  createdAt: number;
}

export interface CompletedTrackSummary {
  id: string;
  videoId: string;
  sourceLang: string;
  targetLang: string;
  title: string;
  author: string;
  cueCount: number;
  model: string;
  completedAt: number;
  lastAccessAt: number;
}

export interface CachedTrack {
  videoTitle?: string;
  author?: string;
  completedAt?: number;
  id: string;
  videoId: string;
  sourceLang: string;
  targetLang: string;
  model: string;
  cues: TranslatedCue[];
  createdAt: number;
  lastAccessAt: number;
  fallbackChunks?: number;
  transcript?: boolean;
}

export type PanelState =
  | { status: 'IDLE' | 'EXTRACTING' | 'NO_CAPTIONS' }
  | { status: 'TRANSLATING'; completed: number; total: number; translatedCues?: number; progressPercent?: number; notice?: string }
  | { status: 'READY'; mode: SubtitleMode; fromCache?: boolean; fallbackChunks?: number; congestedChunks?: number; cacheWarning?: string; transcript?: boolean; notice?: string }
  | { status: 'ERROR'; message: string };

export interface Json3Document {
  events: unknown[];
}

export type CaptionFailure =
  | { status: 'PLAYER_NOT_READY' | 'NO_CAPTIONS' | 'VIDEO_CHANGED' | 'NATIVE_CAPTIONS_REQUIRED' }
  | { status: 'FETCH_FAILED'; httpStatus?: number }
  | { status: 'INVALID_JSON3' | 'BRIDGE_TIMEOUT' | 'EMPTY_BODY' | 'BRIDGE_ERROR' }
  | { status: 'TRANSCRIPT_FAILED'; httpStatus?: number; empty: boolean };

export type CaptionBridgeResult =
  | { status: 'OK'; video: VideoMeta; tracks: CaptionTrackInfo[] }
  | { status: 'OK'; video: VideoMeta; track: CaptionTrackInfo; json3: Json3Document }
  | CaptionFailure;

export const TRANSLATION_TARGET_LANG = 'zh-CN';
export const CACHE_CHANGED_KEY = 'subtitleCacheChanged';
export const CACHE_CLEARED_KEY = 'subtitleCacheCleared';

export const BRIDGE_NAMESPACE = 'yt-ai-subtitles:bridge:v1';

export type CaptionOperation = 'GET_VIDEO' | 'GET_CAPTIONS' | 'GET_NATIVE_CAPTIONS';

export function isCaptionOperation(value: unknown): value is CaptionOperation {
  return value === 'GET_VIDEO' || value === 'GET_CAPTIONS' || value === 'GET_NATIVE_CAPTIONS';
}

export interface CaptionBridgeRequest {
  namespace: typeof BRIDGE_NAMESPACE;
  direction: 'request';
  requestId: string;
  operation: CaptionOperation;
}

export interface CaptionBridgeResponse {
  namespace: typeof BRIDGE_NAMESPACE;
  direction: 'response';
  requestId: string;
  result: CaptionBridgeResult;
}

export type BackgroundRequest =
  | { type: 'GET_TASK_CENTER' }
  | { type: 'ATTACH_TRANSLATION'; videoId: string; sourceLang?: string; requestId?: string }
  | { type: 'CANCEL_TRANSLATION' | 'REMOVE_TASK' | 'RETRY_TASK'; videoId: string; sourceLang: string }
  | { type: 'DELETE_CACHED_TRACK'; videoId: string; sourceLang: string; targetLang?: string }
  | { type: 'OPEN_VIDEO_TAB'; videoId: string }
  | { type: 'TRANSLATE'; video: VideoMeta; track: CaptionTrackInfo; anchors: CaptionAnchor[]; currentTimeMs: number; durationMs?: number; force: boolean; requestId?: string }
  | { type: 'CHECK_TRANSLATION'; videoId: string; sourceLang: string }
  | { type: 'GET_CACHED_TRACK'; videoMeta?: Partial<Pick<VideoMeta, 'title' | 'author'>>; videoId: string; sourceLang: string; targetLang: string }
  | { type: 'TEST_GEMINI_CONNECTION'; apiKey?: string; model?: string }
  | { type: 'GET_CACHE_STATS' | 'CLEAR_CACHE' };

export type RuntimeRequest = { type: CaptionOperation } | BackgroundRequest;

export type RuntimeResult<T extends object = Record<never, never>> =
  | ({ ok: true } & T)
  | { ok: false; message: string };

export interface TranslationSnapshot {
  state: PanelState;
  cues?: TranslatedCue[];
}

// TRANSLATING 携带本段增量，READY 携带完整、排序后的字幕轨。
export type RuntimeUpdate = TranslationSnapshot & {
  type: 'TRANSLATION_UPDATE';
  videoId: string;
  sourceLang: string;
  requestId?: string;
};
