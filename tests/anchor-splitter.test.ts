import { expect, it } from 'vitest';
import { splitLongAnchors } from '../src/shared/anchor-splitter';
import { chunkAnchors } from '../src/shared/chunker';

const text = Array.from({ length: 35 }, (_, i) => 'word' + i + ([7, 16, 25].includes(i) ? '.' : '')).join(' ');
const anchor = { id: 17, startMs: 123, endMs: 12123, text };

it('12 秒 35 词在自然停顿切开，按词数插值并连续编号', () => {
  const parts = splitLongAnchors([anchor, { ...anchor, startMs: 13000, endMs: 14000, text: 'Next.' }]);
  expect(parts.map(p => p.id)).toEqual([0, 1, 2, 3, 4]);
  expect(parts.slice(0, 4).map(p => p.text).join(' ')).toBe(text);
  expect(parts[0].startMs).toBe(123);
  expect(parts[0].endMs).toBe(123 + Math.round(12000 * 8 / 35));
  expect(parts[3].endMs).toBe(12123);
  for (let i = 0; i < 4; i++) {
    expect(parts[i].endMs).toBeGreaterThan(parts[i].startMs);
    if (i) expect(parts[i].startMs).toBe(parts[i - 1].endMs);
  }
});

it('时长或词数独立触发，极短区间不生成零时长锚点', () => {
  expect(splitLongAnchors([{ ...anchor, text: 'one two three four' }])).toHaveLength(3);
  expect(splitLongAnchors([{ ...anchor, endMs: 125 }]).map(p => p.endMs)).toEqual([124, 125]);
  expect(splitLongAnchors([{ ...anchor, endMs: 5123, text: 'word '.repeat(15) }])).toHaveLength(1);
});

it('20 分钟微锚点和密集词级轨切块后完整覆盖', () => {
  const parts = splitLongAnchors(Array.from({ length: 100 }, (_, i) =>
    ({ ...anchor, startMs: i * 12000, endMs: (i + 1) * 12000 })));
  expect(parts).toHaveLength(400);
  expect(chunkAnchors(parts).flatMap(c => c.anchors)).toEqual(parts);
  const dense = Array.from({ length: 4000 }, (_, id) =>
    ({ id, startMs: id * 300, endMs: (id + 1) * 300, text: 'word' }));
  expect(chunkAnchors(dense).flatMap(c => c.anchors)).toEqual(dense);
});
