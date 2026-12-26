import { expect, it } from 'vitest';
import { originalCaptionUrl } from '../src/injected/timedtext';
import { translationUnits } from '../src/shared/anchor-splitter';
import { alignTranslatedCues } from '../src/shared/aligner';
import { splitLongCues } from '../src/shared/cue-splitter';
import { parseJson3 } from '../src/shared/json3-parser';

it('播放器翻译轨仅去掉 tlang，不改参数顺序和签名编码', () => {
  const url = new URL('https://www.youtube.com/api/timedtext?v=abcd&lang=en&kind=asr&tlang=zh-Hans&fmt=json3&test=a%20b~%2f');
  const original = originalCaptionUrl(url)!;
  expect(original.href).toBe(url.href.replace('&tlang=zh-Hans', ''));
  expect(originalCaptionUrl(original)).toBeUndefined();
  expect(originalCaptionUrl(new URL('https://www.youtube.com/watch?tlang=en'))).toBeUndefined();
});

it('英文原声轨保留词起点和停顿，多个时长不等的词只在真实边界切分', () => {
  const words = parseJson3({ events: [
    { tStartMs: 2080, dDurationMs: 3679, segs: [
      { utf8: 'javascript' }, { utf8: ' a', tOffsetMs: 880 }, { utf8: ' high', tOffsetMs: 1119 },
      { utf8: ' level', tOffsetMs: 1359 }, { utf8: ' single', tOffsetMs: 1680 },
      { utf8: ' threaded', tOffsetMs: 1920 }, { utf8: ' garbage', tOffsetMs: 2320 },
      { utf8: ' collected', tOffsetMs: 2640 }, { utf8: ' interpreted', tOffsetMs: 3120 },
    ] },
    { tStartMs: 7000, dDurationMs: 2500, segs: [{ utf8: 'The next phrase.' }] },
  ] });
  const units = translationUnits(words);
  expect(units.map(u => u.text).join(' ')).toBe(words.map(w => w.text).join(' '));
  expect(units.at(-1)?.startMs).toBe(7000);
  expect(units.at(-2)?.endMs).toBe(5759);
  for (const u of units) expect(words.some(w => w.startMs === u.startMs)).toBe(true);
});

const units = translationUnits([
  { id: 0, startMs: 0, endMs: 2070, text: 'The browser will execute it.' },
  { id: 1, startMs: 2070, endMs: 4100, text: 'When you open that HTML file.' },
]);

it('覆盖全部编号但文本错位时拒绝发布，不把缺失的片尾缓存成完成', () => {
  const result = alignTranslatedCues([
    { startId: 0, endId: 0, en: 'When you open that HTML file.', zh: '打开那个文件时' },
    { startId: 1, endId: 1, en: 'By defining a function for the click event.', zh: '为点击事件定义一个函数' },
    { startId: 0, endId: 1, en: 'The browser will execute it.', zh: '浏览器会执行它' },
  ], units);
  expect(result).toEqual({ coverage: 0, needsRetry: true, cues: [] });
});

it('保留真实单句边界，容许校对大小写及标点，不按中文长度再次摊时', () => {
  const item = { startId: 0, endId: 0, en: 'The Browser will execute it!', zh: '字'.repeat(23) };
  const result = alignTranslatedCues([item], units);
  expect(result.cues[0]).toMatchObject({ ...item, startMs: 0, endMs: 2070 });
  expect(splitLongCues(result.cues, units)).toEqual(result.cues);
});

it('滚动字幕不会把末句延到视频结束之后', () => {
  const tail = [{ id: 0, text: 'one', startMs: 155360, endMs: 157599 }];
  expect(translationUnits(tail, 155781)[0].endMs).toBe(155781);
  expect(translationUnits(tail)[0].endMs).toBe(157599);
});

it('把有精确词时刻的条件从句与主句分开，不把下一行的宾语移到主句', () => {
  const input = 'then the browser will execute it when you open that html file'.split(' ');
  const times = [83680, 83840, 84000, 84320, 84560, 84960, 85040, 85200, 85360, 85600, 85759, 86400, 86799];
  const grouped = translationUnits(input.map((text, id) => ({ id, text, startMs: times[id], endMs: times[id + 1] })));
  expect(grouped.map(a => [a.startMs, a.text])).toEqual([
    [83680, 'then the browser will execute it'],
    [85040, 'when you open that html file'],
  ]);
});

it('锁定后流式数据与最终响应逐行一致，不会因为中间一行拒收而推迟后续句子', () => {
  const lines = ['The first line.', 'Second item.', 'Third subject.'].map((text, id) =>
    ({ id, text, startMs: id * 2300, endMs: id * 2300 + 2150, fixed: true }));
  const translated = lines.map(({ id, text }) => ({ startId: id, endId: id, en: text, zh: '译文' }));
  const broken = [...translated];
  broken[1] = { ...broken[1], en: 'By defining a function for the click event.' };
  const partial = alignTranslatedCues(broken, lines);
  expect(partial.needsRetry).toBe(true);
  expect(partial.cues.map(c => c.startMs)).toEqual([0, 4600]);
  expect(alignTranslatedCues(translated, lines).cues[2]).toEqual(partial.cues[1]);
});
