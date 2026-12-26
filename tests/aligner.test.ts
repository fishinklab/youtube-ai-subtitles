import { describe, expect, it } from 'vitest';
import { alignTranslatedCues, buildFallbackCues, fillUntranslatedGaps, mergeTranslatedCues } from '../src/shared/aligner';
import type { CaptionAnchor } from '../src/shared/types';

const anchors: CaptionAnchor[] = [
  { id: 10, startMs: 123, endMs: 304, text: 'An' },
  { id: 11, startMs: 309, endMs: 791, text: 'Agent.' },
  { id: 13, startMs: 850, endMs: 1209, text: 'Run' },
  { id: 14, startMs: 1210, endMs: 1675, text: 'it!' },
  { id: 16, startMs: 3200, endMs: 3501, text: 'Again.' },
];

const item = (startId: number, endId: number, en = 'Correct', zh = '校正') => ({ startId, endId, en, zh });

describe('毫秒级锚点对齐', () => {
  it('使用原始锚点时间，不依赖编号连续性或模型时间戳', () => {
    const result = alignTranslatedCues([item(10, 11), item(13, 16)], anchors);
    expect(result.cues.map(({ startMs, endMs }) => [startMs, endMs])).toEqual([[123, 791], [850, 3501]]);
    expect(result.coverage).toBe(1);
    expect(result.needsRetry).toBe(false);
  });

  it('处理越界、非整数、空文本、乱序、反向范围、重复起点及重叠', () => {
    const result = alignTranslatedCues([
      item(16, 13), null, item(10, 12), item(10.5, 10), item(10, 14),
      item(10, 13), item(11, 11, '', '空'),
    ], anchors);
    expect(result.cues.map(({ startId, endId, startMs, endMs }) => [startId, endId, startMs, endMs]))
      .toEqual([[10, 11, 123, 791], [13, 16, 850, 3501]]);
    expect(result.coverage).toBe(1);
  });

  it('用实际覆盖的唯一锚点计算重试阈值', () => {
    expect(alignTranslatedCues([], anchors)).toMatchObject({ coverage: 0, needsRetry: true });
    expect(alignTranslatedCues([item(10, 11), item(10, 11)], anchors))
      .toMatchObject({ coverage: 0.4, needsRetry: true });
    expect(alignTranslatedCues([item(10, 13)], anchors)).toMatchObject({ coverage: 0.6, needsRetry: true });
  });

  it('以标点、时长和停顿保留原文，也能填补部分字幕缺口', () => {
    const fallback = buildFallbackCues(anchors);
    expect(fallback.map(({ en, zh, startMs, endMs }) => [en, zh, startMs, endMs])).toEqual([
      ['An Agent.', '', 123, 791], ['Run it!', '', 850, 1675], ['Again.', '', 3200, 3501],
    ]);
    const { cues } = alignTranslatedCues([item(10, 13)], anchors);
    expect(fillUntranslatedGaps(cues, anchors).map(({ startId, endId, zh }) => [startId, endId, zh]))
      .toEqual([[10, 13, '校正'], [14, 14, ''], [16, 16, '']]);
    expect(buildFallbackCues([
      { id: 0, startMs: 10, endMs: 5010, text: 'one' },
      { id: 1, startMs: 5011, endMs: 5012, text: 'two' },
      { id: 2, startMs: 7000, endMs: 8000, text: 'three' },
    ]).map(({ en }) => en)).toEqual(['one', 'two', 'three']);
  });

  it('合并乱序回调结果，按下一字幕的锚点时间消除段间重叠', () => {
    const [a, b] = buildFallbackCues(anchors);
    const overlaps = { ...a, endMs: 999 };
    const map = new Map([[1, [b]], [0, [overlaps]]]);
    expect(mergeTranslatedCues(map)).toEqual([{ ...overlaps, endMs: 850 }, b]);
    expect(overlaps.endMs).toBe(999);
  });
});

it('按非连续原始编号回填英文，保留固定时间及专名', () => {
  const input = [{ ...anchors[2], fixed: true, text: '  hello   iPhone API ' }];
  const result = alignTranslatedCues([{ i: 13, z: ' 你好 ' }, { i: 0, z: '越界' }], input);
  expect(result.cues).toEqual([{ startId: 13, endId: 13, startMs: 850, endMs: 1209, en: 'Hello iPhone API', zh: '你好', fixed: true }]);
  expect(alignTranslatedCues([{ i: 13, z: ' ' }], input).needsRetry).toBe(true);
});
