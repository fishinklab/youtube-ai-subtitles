import { describe, expect, it } from 'vitest';
import { cuesToSrt, formatSrtTimestamp } from '../src/shared/srt';
import type { TranslatedCue } from '../src/shared/types';

const cue: TranslatedCue = {
  startId: 0, endId: 1, startMs: 3_661_005, endMs: 3_662_012, en: 'Use an Agent.', zh: '用一个 Agent。',
};
const header = '1\n01:01:01,005 --> 01:01:02,012\n';

describe('SRT 导出', () => {
  it('默认中文在上，也可将校正后的英文放在上面', () => {
    expect(cuesToSrt([cue], 'bilingual')).toBe(header + '用一个 Agent\nUse an Agent.\n\n');
    expect(cuesToSrt([cue], 'bilingual', { chineseFirst: false })).toBe(header + 'Use an Agent.\n用一个 Agent\n\n');
  });

  it('支持中文、英文、无译文回退和可选的 UTF-8 BOM', () => {
    expect(cuesToSrt([cue], 'chinese')).toBe(header + '用一个 Agent\n\n');
    expect(cuesToSrt([cue], 'english', { bom: true })).toBe('\uFEFF' + header + 'Use an Agent.\n\n');
    expect(cuesToSrt([{ ...cue, zh: '' }], 'chinese')).toBe(header + 'Use an Agent.\n\n');
    expect(cuesToSrt([], 'bilingual')).toBe('');
  });

  it('递增编号、消除正文中的块分隔并支持超过两位的小时数', () => {
    expect(cuesToSrt([cue, { ...cue, en: 'Next\r\n\r\nline.', startMs: 3_663_000, endMs: 3_664_000 }], 'english'))
      .toBe(header + 'Use an Agent.\n\n2\n01:01:03,000 --> 01:01:04,000\nNext\nline.\n\n');
    expect(formatSrtTimestamp(0)).toBe('00:00:00,000');
    expect(formatSrtTimestamp(86_400_007)).toBe('24:00:00,007');
    expect(formatSrtTimestamp(360_000_000)).toBe('100:00:00,000');
  });
});
