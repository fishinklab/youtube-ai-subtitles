import { describe, expect, it } from 'vitest';
import { BACKGROUND_PRESETS, computeResponsiveSubtitleMetrics, DEFAULT_PREFERENCES, findSubtitle, safeSrtFilename, subtitleLines, updatePreferences } from '../src/content/subtitle-lookup';
import type { TranslatedCue } from '../src/shared/types';

const first: TranslatedCue = { startId: 0, endId: 2, startMs: 500, endMs: 1234, zh: '第一段', en: 'First.' };
const second: TranslatedCue = { startId: 3, endId: 5, startMs: 1234, endMs: 2200, zh: '第二段', en: 'Second.' };
const third: TranslatedCue = { startId: 6, endId: 8, startMs: 2800, endMs: 3400, zh: '', en: 'Third.' };
const cues = [first, second, third];

describe('字幕时间定位', () => {
  it('按毫秒匹配当前段，也支持跳转到后面的段落', () => {
    expect(findSubtitle(cues, 731)).toBe(first);
    expect(findSubtitle(cues, 1650)).toBe(second);
    expect(findSubtitle(cues, 3250)).toBe(third);
  });

  it('在连续边界切换到后一段，结束毫秒不再显示前一段', () => {
    expect(findSubtitle(cues, 499.9)).toBeNull();
    expect(findSubtitle(cues, 500)).toBe(first);
    expect(findSubtitle(cues, 1233.99)).toBe(first);
    expect(findSubtitle(cues, 1234)).toBe(second);
    expect(findSubtitle(cues, 2200)).toBeNull();
    expect(findSubtitle(cues, 2800)).toBe(third);
    expect(findSubtitle(cues, 3400)).toBeNull();
  });

  it('空轨、空档和非法时间返回 null', () => {
    expect(findSubtitle([], 500)).toBeNull();
    expect(findSubtitle(cues, 2499)).toBeNull();
    expect(findSubtitle(cues, 30_000)).toBeNull();
    expect(findSubtitle(cues, NaN)).toBeNull();
    expect(findSubtitle(cues, Infinity)).toBeNull();
  });
});

describe('字幕显示设置', () => {
  const zh = { language: 'zh', text: first.zh };
  const en = { language: 'en', text: first.en };

  it('切换四种模式与双语顺序', () => {
    expect(subtitleLines(first, DEFAULT_PREFERENCES)).toEqual([zh, en]);
    const englishFirst = updatePreferences(DEFAULT_PREFERENCES, { chineseFirst: false });
    expect(subtitleLines(first, englishFirst)).toEqual([en, zh]);
    expect(subtitleLines(first, updatePreferences(englishFirst, { mode: 'chinese' }))).toEqual([zh]);
    expect(subtitleLines(first, updatePreferences(englishFirst, { mode: 'english' }))).toEqual([en]);
    expect(subtitleLines(first, updatePreferences(englishFirst, { mode: 'native' }))).toEqual([]);
  });

  it('没有中文译文时回退英文，空档不渲染空行', () => {
    const english = [{ language: 'en', text: third.en }];
    expect(subtitleLines(third, DEFAULT_PREFERENCES)).toEqual(english);
    expect(subtitleLines(third, { ...DEFAULT_PREFERENCES, mode: 'chinese' })).toEqual(english);
    expect(subtitleLines(null, DEFAULT_PREFERENCES)).toEqual([]);
  });

  it('合并局部设置，约束字号和不透明度，忽略非有限数值', () => {
    const minimum = updatePreferences(DEFAULT_PREFERENCES, { fontScale: 0.5, backgroundOpacity: -0.2 });
    expect(minimum).toEqual({ ...DEFAULT_PREFERENCES, fontScale: 0.75, backgroundOpacity: 0 });
    const maximum = updatePreferences(minimum, { mode: 'english', fontScale: 2, backgroundOpacity: 1.1 });
    expect(maximum).toEqual({ ...DEFAULT_PREFERENCES, mode: 'english', fontScale: 1.5, backgroundOpacity: 0.95 });
    expect(updatePreferences(maximum, { fontScale: NaN, backgroundOpacity: Infinity })).toEqual(maximum);
    expect(updatePreferences(maximum, { fontScale: 1.04, backgroundOpacity: 0.81 }))
      .toMatchObject({ fontScale: 1.05, backgroundOpacity: 0.81 });
  });
});

describe('SRT 文件名', () => {
  it('保留中文与 Unicode，清洗路径和控制字符，只保留一个后缀', () => {
    expect(safeSrtFilename('  标题 / 🎬 \\ 问答:?* "<AI>|\n.SRT  ')).toBe('标题 🎬 问答 AI.srt');
    expect(safeSrtFilename('../..')).toBe('字幕.srt');
    expect(safeSrtFilename('')).toBe('字幕.srt');
    expect(safeSrtFilename('COM1.srt')).toBe('_COM1.srt');
  });

  it('限制文件名长度且不截断代理对', () => {
    expect(safeSrtFilename('😀'.repeat(70))).toBe(`${'😀'.repeat(64)}.srt`);
  });
});

describe('字幕样式', () => {
  it('默认无底，三个快捷档均能直接应用', () => {
    expect(DEFAULT_PREFERENCES).toMatchObject({ backgroundOpacity: 0, fontScale: 1 });
    expect(BACKGROUND_PRESETS.map(({ label, opacity }) => [
      label, updatePreferences(DEFAULT_PREFERENCES, { backgroundOpacity: opacity }).backgroundOpacity,
    ])).toEqual([['无底', 0], ['轻底', 0.45], ['深底', 0.75]]);
  });

  it.each([
    [420, 236, 1, 12, 10, 16, 54],
    [854, 480, 1, 21.4, 15.4, 24, 54],
    [1440, 720, 1, 32.4, 23.3, 36, 76],
    [1920, 1080, 1, 48, 34.6, 54, 76],
    [405, 720, 1, 12, 10, 16, 76],
    [1920, 1080, 1.5, 56, 40, 54, 76],
    [1440, 720, 0.75, 24.3, 17.5, 36, 76],
  ])('%d × %d 在倍率 %s 下的双语字号与边距', (w, h, scale, zhPx, enPx, hidden, visible) => {
    const metrics = computeResponsiveSubtitleMetrics(w, h, scale);
    expect(metrics).toMatchObject({ zhPx, enPx });
    expect(metrics.bottomHidden).toBeCloseTo(hidden);
    expect(metrics.bottomVisible).toBeCloseTo(visible);
  });
});

it.each([
  [1280, 720, 0, 36, 76],
  [640, 900, 0.1, 54, 112],
  [1920, 1080, -1, 22, 44],
  [1280, 720, 2, 598, 638],
  [3840, 2160, NaN, 60, 76],
  [7680, 4320, -1, 0, 0],
])('播放器 %d × %d 偏移 %s 按有效高度计算并限制范围', (w, h, ratio, bottomHidden, bottomVisible) => {
  expect(computeResponsiveSubtitleMetrics(w, h, 1, ratio)).toMatchObject({ bottomHidden, bottomVisible });
});
