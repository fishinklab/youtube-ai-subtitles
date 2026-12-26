import { describe, expect, it } from 'vitest';
import { selectPreferredTrack } from '../src/shared/caption-tracks';
import { parseJson3 } from '../src/shared/json3-parser';
import type { CaptionTrackInfo } from '../src/shared/types';

describe('JSON3 字幕微锚点', () => {
  it('用 ASR 词级偏移计算起止时间，并保留同一偏移的分段文字', () => {
    expect(parseJson3({
      events: [{
        tStartMs: 1000, dDurationMs: 900,
        segs: [
          { utf8: 'You' },
          { utf8: ' can', tOffsetMs: 200 },
          { utf8: ' do', tOffsetMs: 450 },
          { utf8: ' it', tOffsetMs: 600 },
          { utf8: '!', tOffsetMs: 600 },
        ],
      }],
    })).toEqual([
      { id: 0, startMs: 1000, endMs: 1200, text: 'You' },
      { id: 1, startMs: 1200, endMs: 1450, text: 'can' },
      { id: 2, startMs: 1450, endMs: 1600, text: 'do' },
      { id: 3, startMs: 1600, endMs: 1900, text: 'it!' },
    ]);
  });

  it('将无偏移的人工字幕合并成整句，解码实体并归一空白', () => {
    expect(parseJson3({
      events: [{
        tStartMs: 20, dDurationMs: 500,
        segs: [{ utf8: 'A &amp; B\n' }, { utf8: '&ldquo;C&#39;s &#x1F44B;&rdquo;&nbsp; ' }],
      }],
    })).toEqual([{ id: 0, startMs: 20, endMs: 520, text: 'A & B “C\'s 👋”' }]);
  });

  it('过滤纯音乐和掌声事件，保留混有舞台提示的说话内容', () => {
    expect(parseJson3({
      events: [
        { tStartMs: 0, dDurationMs: 10, segs: [{ utf8: '&#91;Music&#93;' }] },
        { tStartMs: 10, dDurationMs: 10, segs: [{ utf8: '[Ap', tOffsetMs: 0 }, { utf8: 'plause]', tOffsetMs: 5 }] },
        { tStartMs: 20, dDurationMs: 15, segs: [{ utf8: '[Music] Hello\nworld.' }] },
        { tStartMs: 35, dDurationMs: 10, segs: [{ utf8: '\n\t&nbsp;' }] },
      ],
    })).toEqual([{ id: 0, startMs: 20, endMs: 35, text: 'Hello world.' }]);
  });

  it('跳过异常空事件和不可用的时间数据', () => {
    expect(parseJson3(null)).toEqual([]);
    expect(parseJson3({ events: 'invalid' })).toEqual([]);
    expect(parseJson3({
      events: [
        null, {}, { tStartMs: 0, segs: [] }, { tStartMs: 100, segs: [null, { utf8: 42 }] },
        { tStartMs: -1, segs: [{ utf8: 'invalid' }] },
        { tStartMs: Infinity, segs: [{ utf8: 'invalid' }] },
        { tStartMs: 10, dDurationMs: 5, segs: [{ utf8: 'invalid', tOffsetMs: 9 }] },
      ],
    })).toEqual([]);
  });

  it('处理乱序、重叠、同起点和缺失时长，锚点严格按时间递增', () => {
    expect(parseJson3({
      events: [
        { tStartMs: 20, segs: [{ utf8: 'B' }] },
        { tStartMs: 10, dDurationMs: 200, segs: [{ utf8: 'A' }] },
        { tStartMs: 20, segs: [{ utf8: 'B' }] },
        { tStartMs: 20, segs: [{ utf8: 'C' }] },
        { tStartMs: 30, dDurationMs: 0, segs: [{ utf8: 'D' }] },
      ],
    })).toEqual([
      { id: 0, startMs: 10, endMs: 20, text: 'A' },
      { id: 1, startMs: 20, endMs: 30, text: 'B C' },
      { id: 2, startMs: 30, endMs: 31, text: 'D' },
    ]);
  });
});

describe('字幕轨优先级', () => {
  const manualEnglish: CaptionTrackInfo = {
    id: 'en-GB', name: 'English (UK)', languageCode: 'en-GB', kind: 'manual', isDefault: false,
  };
  const autoEnglish: CaptionTrackInfo = {
    ...manualEnglish, id: 'a.en', languageCode: 'en', kind: 'asr',
  };
  const french: CaptionTrackInfo = {
    ...manualEnglish, id: 'fr', name: 'Français', languageCode: 'fr',
  };
  const japanese: CaptionTrackInfo = {
    ...french, id: 'ja', name: '日本語', languageCode: 'ja', isDefault: true,
  };

  it('人工英文优先于自动英文，地区变体也视为英文', () => {
    expect(selectPreferredTrack([japanese, autoEnglish, manualEnglish])).toBe(manualEnglish);
  });

  it('缺少人工英文时优先选择自动英文', () => {
    expect(selectPreferredTrack([japanese, autoEnglish])).toBe(autoEnglish);
  });

  it('没有英文时使用默认原声轨，缺少默认标记时沿用播放器轨道顺序', () => {
    expect(selectPreferredTrack([french, japanese])).toBe(japanese);
    expect(selectPreferredTrack([french])).toBe(french);
    expect(selectPreferredTrack([])).toBeUndefined();
  });
});

it('缺时长的英文短句不延伸到长静音之后，后一句原始起点不变', () => {
  expect(parseJson3({ events: [
    { tStartMs: 120, segs: [{ utf8: 'Hello world' }] },
    { tStartMs: 8020, dDurationMs: 400, segs: [{ utf8: 'Again' }] },
  ] }).map(a => [a.startMs, a.endMs])).toEqual([[120, 920], [8020, 8420]]);
});
