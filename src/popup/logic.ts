import { DEFAULT_SETTINGS, FLASH_MODEL, NEON_MODEL } from '../shared/settings';
import type { BackgroundRequest, CompletedTrackSummary, TaskItem, GeminiConnection, UserSettings } from '../shared/types';

export const CONNECTION_LABELS = {
  unconfigured: '未配置',
  untested: '待测试',
  testing: '测试中',
  connected: '已连通',
  failed: '连接失败',
} as const;

export type ConnectionState = keyof typeof CONNECTION_LABELS;
export type ModelSettings = Pick<UserSettings, 'model' | 'customModel'>;

export function readModelSelection({ model, customModel }: ModelSettings): Required<ModelSettings> {
  const saved = model.trim();
  if (saved === FLASH_MODEL || saved === NEON_MODEL) {
    return { model: saved, customModel: customModel?.trim() ?? '' };
  }

  // 兼容直接把自定义 ID 写入 model 的旧设置。
  return { model: DEFAULT_SETTINGS.model, customModel: customModel?.trim() || saved };
}

export function connectionFallback({ model, fallbackFrom }: GeminiConnection) {
  if (fallbackFrom === undefined) return;
  return {
    selection: readModelSelection({ model }),
    message: `已连通 · 已自动切换至可用模型 ${model}`,
  };
}

export function validateApiKey(value: string): { key: string; error?: string } {
  const key = value.trim();
  if (!key) return { key, error: '请填写 Gemini API Key。' };
  if (/[\s\p{Cc}]/u.test(key)) return { key, error: 'API Key 内含空格或无效字符，请重新复制。' };
  return { key };
}

export function defaultPage(apiKey: string) {
  return apiKey.trim() ? 'tasks' : 'settings';
}

export function relativeTime(timestamp: number, now = new Date()) {
  const date = new Date(timestamp);
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (date.toDateString() === now.toDateString()) {
    if (now.getTime() - timestamp < 60_000) return '刚刚';
    return '今天 ' + date.toTimeString().slice(0, 5);
  }
  if (date.toDateString() === yesterday.toDateString()) return '昨天';
  return date.toLocaleDateString('zh-CN');
}

export function taskStatus(task: Pick<TaskItem, 'status' | 'notice' | 'progressPercent' | 'translatedCues' | 'errorMessage'>) {
  if (task.status === 'failed') return task.errorMessage || '精翻失败';
  if (task.status === 'queued') return '排队等待中';
  return task.notice || `流式精翻中 · ${task.progressPercent}% · 已出 ${task.translatedCues} 句`;
}

export type CardAction = 'OPEN_VIDEO_TAB' | 'DELETE_CACHED_TRACK' | 'CANCEL_TRANSLATION' | 'REMOVE_TASK' | 'RETRY_TASK';
type TrackRef = Pick<CompletedTrackSummary, 'videoId' | 'sourceLang'> & { targetLang?: string };

export async function runAction(type: CardAction, item: TrackRef, send: (message: BackgroundRequest) => Promise<object>) {
  const { videoId, sourceLang, targetLang } = item;
  if (type !== 'OPEN_VIDEO_TAB') {
    try {
      await send(type === 'DELETE_CACHED_TRACK' ? { type, videoId, sourceLang, targetLang } : { type, videoId, sourceLang });
      return 'refresh';
    } catch (error) {
      if (type !== 'RETRY_TASK' || !(error instanceof Error) || !error.message.includes('打开视频')) throw error;
    }
  }
  await send({ type: 'OPEN_VIDEO_TAB', videoId });
  return 'close';
}
