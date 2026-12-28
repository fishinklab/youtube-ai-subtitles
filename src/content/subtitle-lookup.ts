import { DEFAULT_SETTINGS, normalizeBottomOffset, normalizeFontScale } from '../shared/settings';
import type { SubtitleMode, TranslatedCue, UserSettings } from '../shared/types';

export type SubtitlePreferences = Pick<UserSettings, 'mode' | 'bottomOffsetRatio' | 'fontScale' | 'backgroundOpacity' | 'chineseFirst'>;

export const DEFAULT_PREFERENCES: SubtitlePreferences = {
  mode: DEFAULT_SETTINGS.mode,
  bottomOffsetRatio: DEFAULT_SETTINGS.bottomOffsetRatio,
  fontScale: DEFAULT_SETTINGS.fontScale,
  backgroundOpacity: DEFAULT_SETTINGS.backgroundOpacity,
  chineseFirst: DEFAULT_SETTINGS.chineseFirst,
};

export const BACKGROUND_PRESETS = [
  { label: '无底', opacity: 0 },
  { label: '轻底', opacity: 0.45 },
  { label: '深底', opacity: 0.75 },
] as const;

export function computeResponsiveSubtitleMetrics(width: number, height: number, fontScale: number, bottomOffsetRatio = 0) {
  const baseZh = Math.min(width * 0.025, height * 0.045);
  const zhPx = Math.min(56, Math.max(12, Math.round(baseZh * fontScale * 10) / 10));
  const effectiveHeight = Math.min(height, width * 9 / 16);
  const defaultBottomHidden = Math.max(16, Math.min(60, Math.round(effectiveHeight * 0.05)));
  const defaultBottomVisible = Math.max(defaultBottomHidden, Math.max(54, Math.min(76, Math.round(height * 0.11))));
  const offsetPx = Math.round(normalizeBottomOffset(bottomOffsetRatio) * effectiveHeight);
  const bottom = (base: number) => Math.min(height, Math.max(0, base + offsetPx));
  return {
    zhPx,
    enPx: Math.min(40, Math.max(10, Math.round(zhPx * 0.72 * 10) / 10)),
    effectiveHeight,
    bottomHidden: bottom(defaultBottomHidden),
    bottomVisible: bottom(defaultBottomVisible),
  };
}

export const SUBTITLE_MODE_LABELS: Record<SubtitleMode, string> = {
  bilingual: '双语',
  chinese: '纯中文',
  english: '仅英文',
  native: '原版',
};

export function updatePreferences(
  current: SubtitlePreferences, patch: Partial<SubtitlePreferences>,
): SubtitlePreferences {
  const { mode, fontScale, backgroundOpacity, chineseFirst } = { ...current, ...patch };
  return {
    mode: Object.hasOwn(SUBTITLE_MODE_LABELS, mode) ? mode : current.mode,
    bottomOffsetRatio: normalizeBottomOffset(patch.bottomOffsetRatio ?? current.bottomOffsetRatio),
    fontScale: Number.isFinite(fontScale) ? normalizeFontScale(fontScale) : current.fontScale,
    backgroundOpacity: Number.isFinite(backgroundOpacity)
      ? Math.min(0.95, Math.max(0, backgroundOpacity)) : current.backgroundOpacity,
    chineseFirst: typeof chineseFirst === 'boolean' ? chineseFirst : current.chineseFirst,
  };
}

// 精翻轨已按时间升序排列，且每段为左闭右开区间。
export function findSubtitle(cues: readonly TranslatedCue[], timeMs: number): TranslatedCue | null {
  if (!Number.isFinite(timeMs)) return null;
  let left = 0;
  let right = cues.length - 1;
  while (left <= right) {
    const middle = (left + right) >>> 1;
    const cue = cues[middle];
    if (timeMs < cue.startMs) right = middle - 1;
    else if (timeMs >= cue.endMs) left = middle + 1;
    else return cue;
  }
  return null;
}

type SubtitleLine = { language: 'zh' | 'en'; text: string };

export function subtitleLines(
  cue: TranslatedCue | null, { mode, chineseFirst }: Pick<SubtitlePreferences, 'mode' | 'chineseFirst'>,
): SubtitleLine[] {
  if (!cue || mode === 'native') return [];
  const en: SubtitleLine = { language: 'en', text: cue.en.trim() };
  const zh: SubtitleLine = { language: 'zh', text: cue.zh.trim() };
  if (mode === 'chinese') return zh.text ? [zh] : en.text ? [en] : [];
  if (mode === 'english') return en.text ? [en] : [];
  return (chineseFirst ? [zh, en] : [en, zh]).filter(({ text }) => text);
}

export function safeSrtFilename(title: string): string {
  const cleaned = title.replace(/[\\/:*?"<>|\p{Cc}]/gu, ' ').replace(/\s+/gu, ' ').trim();
  const basename = [...cleaned.replace(/\.srt$/i, '')].slice(0, 64).join('').replace(/^[ .]+|[ .]+$/gu, '');
  if (!basename) return '字幕.srt';
  return /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(basename)
    ? `_${basename}.srt` : `${basename}.srt`;
}
