import { expect, it } from 'vitest';
import { splitLongCues } from '../src/shared/cue-splitter';
import { cuesToSrt } from '../src/shared/srt';

const first = '先把所有的字幕都读进来。';
const second = '然后再跟着说话的节奏逐句显示。';
const cue = { startId: 0, endId: 5, startMs: 500, endMs: 5500,
  zh: first + second, en: 'Read the subtitles first. Then show each line in sync with the speaker.' };

it('中英文在对应句末切开，按英文词数分配时长，导出的 SRT 保持一致', () => {
  const parts = splitLongCues([cue]);
  expect(parts.map(p => p.zh)).toEqual([first.slice(0, -1), second.slice(0, -1)]);
  expect(parts.map(p => p.en)).toEqual(['Read the subtitles first.', 'Then show each line in sync with the speaker.']);
  expect(parts[0].endMs).toBe(500 + Math.round(5000 * 4 / 13));
  expect(cuesToSrt([cue], 'bilingual')).toEqual(cuesToSrt(parts, 'bilingual'));
});

it('无标点超长句均衡切分，保留全部文字且无空隙或重叠', () => {
  const long = { ...cue, zh: '汉'.repeat(73), endMs: 14001 };
  const parts = splitLongCues([long]);
  expect(parts.map(p => p.zh).join('')).toBe(long.zh);
  expect(parts.map(p => p.en).join(' ')).toBe(long.en);
  expect(parts[0].startMs).toBe(long.startMs);
  expect(parts.at(-1)!.endMs).toBe(long.endMs);
  parts.forEach((p, i) => {
    expect([18, 19]).toContain(p.zh.length);
    expect(p.en).toBeTruthy();
    expect(p.endMs - p.startMs).toBeGreaterThanOrEqual(900);
    if (i) expect(p.startMs).toBe(parts[i - 1].endMs);
  });
});

it('句末三字尾巴并入前一意群', () => {
  const parts = splitLongCues([{ ...cue, zh: first + second + '对吧？' }]);
  expect(parts.map(p => p.zh)).toEqual([first.slice(0, -1), second + '对吧？']);
});

it('低于 1800 毫秒不拆，刚好 1800 毫秒不强撑短句', () => {
  expect(splitLongCues([{ ...cue, endMs: 2299 }])).toHaveLength(1);
  expect(splitLongCues([{ ...cue, endMs: 2300 }]).map(p => p.endMs)).toEqual([1054, 2300]);
});

it('按可见字符处理扩展汉字，英文词数和时长可独立触发', () => {
  const short = { ...cue, zh: '  ' + '𠮷'.repeat(20) + '  ', endMs: 5000 };
  expect(splitLongCues([short])).toHaveLength(1);
  expect(splitLongCues([{ ...short, endMs: 5001 }])).toHaveLength(2);
  expect(splitLongCues([{ ...short, en: 'word '.repeat(17) }])).toHaveLength(2);
});

it('标点偏在句首时也一次切到稳定，导出不会再拆', () => {
  const parts = splitLongCues([{ ...cue, zh: '看这里。' + '字'.repeat(21), endMs: 8400 }]);
  expect(parts.every(p => p.endMs - p.startMs <= 5500)).toBe(true);
  expect(splitLongCues(parts)).toEqual(parts);
});

it('跨锚点按原声边界切分，保留短句与静音，不受中文长度或块内编号影响', () => {
  const anchors = [
    { id: 80, startMs: 500, endMs: 1060, text: 'Read the subtitles first.' },
    { id: 81, startMs: 3100, endMs: 5500, text: 'Then show each line in sync with the speaker.' },
  ];
  const parts = splitLongCues([{ ...cue, startId: 80, endId: 81 }], anchors);
  expect(parts.map(p => [p.startId, p.endId, p.startMs, p.endMs])).toEqual([
    [80, 80, 500, 1060], [81, 81, 3100, 5500],
  ]);
  expect(splitLongCues(parts)).toEqual(parts);
});

it.each(['但是', '因为', '所以', '如果', '而且', '然后', '不过', '同时'])('优先在%s之前换行', word => {
  const left = '我们已经完成第一轮测试';
  const right = word + '还要检查最后一段字幕';
  const parts = splitLongCues([{ ...cue, zh: left + right, en: 'We finished testing but still need to check the final subtitles' }]);
  expect(parts.map(p => p.zh)).toEqual([left, right]);
});

it.each(['的', '了', '把', '在', '以及', '和', '与', '及', '被', '给', '向', '对'])('不在%s后切断', word => {
  const zh = '现在请仔细检查这里' + word + '，所有字幕是否完全同步';
  const parts = splitLongCues([{ ...cue, zh }]);
  expect(parts).toHaveLength(2);
  expect(parts[0].zh.endsWith(word)).toBe(false);
  expect(parts.map(p => p.zh).join('')).toBe(zh);
});

it.each('a an the to of in on at for with and or but because that which'.split(' '))('不在 %s 后切断', word => {
  const en = 'one two three four ' + word + ' five six seven eight nine';
  const parts = splitLongCues([{ ...cue, zh: '字'.repeat(24), en }]);
  expect(parts).toHaveLength(2);
  expect(parts[0].en.split(' ').at(-1)).not.toBe(word);
  expect(parts.map(p => p.en).join(' ')).toBe(en);
});

const head = { fixed: true, startId: 1, endId: 1, startMs: 12, endMs: 2012, en: 'We can start', zh: '我们可以开始，' };
const tail = { fixed: true, startId: 2, endId: 2, startMs: 2512, endMs: 3212, en: 'testing!', zh: '测试！' };

it('500ms 内双语合并并保留首尾毫秒，501ms、1200ms、五字或超长不合并', () => {
  expect(splitLongCues([head, tail])).toEqual([{ ...head, endId: 2, endMs: 3212, en: 'We can start testing!', zh: '我们可以开始测试！' }]);
  for (const change of [{ startMs: 2513 }, { endMs: 3712 }, { zh: '就在这时候' }]) {
    expect(splitLongCues([head, { ...tail, ...change }])).toHaveLength(2);
  }
  expect(splitLongCues([{ ...head, zh: '字'.repeat(21) }, tail])).toHaveLength(2);
});

it('优先并入间隔更近的后句，导出保持同样的时间', () => {
  const next = { ...head, startId: 3, endId: 3, startMs: 3312, endMs: 6000, zh: '请打开这个文件。', en: 'Open this file.' };
  const input = [head, { ...tail, zh: '现在，', en: 'Now' }, next];
  const parts = splitLongCues(input);
  expect(parts.map(p => p.zh)).toEqual(['我们可以开始', '现在请打开这个文件']);
  expect(parts[1]).toMatchObject({ en: 'Now Open this file.', startMs: 2512, endMs: 6000 });
  expect(cuesToSrt(input, 'chinese')).toEqual(cuesToSrt(parts, 'chinese'));
});

it('清洗中英文句点逗号，保留问号、叹号、省略号与引号', () => {
  for (const zh of ['你听到了吗？', '太好了！', '等一下…', '“你好、世界”']) {
    expect(splitLongCues([{ ...head, zh: zh + '， 。,.  ' }])[0].zh).toBe(zh);
  }
});

it('无标点时按真实停顿定位词界，两段之间保留静音', () => {
  const anchors = [
    { id: 0, startMs: 12, endMs: 1900, text: 'one two three four' },
    { id: 1, startMs: 2300, endMs: 4500, text: 'five six seven eight nine ten' },
  ];
  const parts = splitLongCues([{ ...cue, startMs: 12, endMs: 4500, endId: 1,
    en: anchors.map(a => a.text).join(' '), zh: '我们先检查音频和字幕接下来再看看画面有没有同步问题' }], anchors);
  expect(parts.map(p => [p.zh.length, p.startMs, p.endMs])).toEqual([[10, 12, 1900], [15, 2300, 4500]]);
});
