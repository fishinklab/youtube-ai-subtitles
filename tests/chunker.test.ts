import { describe, expect, it } from 'vitest';
import { buildPriorityOrder, chunkAnchors, findCurrentChunkIndex } from '../src/shared/chunker';
import { buildTranslationPrompt } from '../src/shared/prompt';
import type { CaptionAnchor } from '../src/shared/types';

function anchorsAt(count: number, spacing: number, textFor: (id: number) => string = () => 'word'): CaptionAnchor[] {
  return Array.from({ length: count }, (_, id) => ({
    id, startMs: id * spacing, endMs: (id + 1) * spacing, text: textFor(id),
  }));
}

describe('字幕切段与优先级', () => {
  it('短片满足时长和词数双上限时整片翻译', () => {
    const anchors = anchorsAt(40, 3000, () => 'a b c d e f g h');
    expect(chunkAnchors(anchors, 60_000).map(c => c.anchors)).toEqual([anchors]);
    anchors[0].text += ' extra';
    expect(chunkAnchors(anchors)).toHaveLength(2);
    expect(chunkAnchors([])).toEqual([]);
  });

  it.each([0, 480_000])('15 分钟视频从 %i 毫秒开始优先翻译 90 秒', time => {
    const anchors = anchorsAt(450, 2000, () => 'one two three four five.');
    const chunks = chunkAnchors(anchors, time);
    const index = findCurrentChunkIndex(chunks, time);
    const order = buildPriorityOrder(chunks.length, index);
    expect(chunks[order[0]]).toMatchObject({ startMs: time, endMs: time + 90_000 });
    expect(chunks[order[1]].endMs - chunks[order[1]].startMs).toBe(210_000);
    expect(chunks.flatMap(c => c.anchors)).toEqual(anchors);
    for (const [i, chunk] of chunks.entries()) {
      if (i) expect(chunk.contextBefore).toEqual(chunks[i - 1].anchors.slice(-2));
      if (chunks[i + 1]) expect(chunk.contextAfter).toEqual(chunks[i + 1].anchors.slice(0, 2));
    }
  });

  it('快速无标点语音受词数上限保护', () => {
    expect(chunkAnchors(anchorsAt(1900, 100)).map(c => c.anchors.length)).toEqual([260, 700, 700, 240]);
  });

  it('在首屏断句窗口内优先取句末', () => {
    expect(chunkAnchors(anchorsAt(250, 1000, id => id === 92 ? 'word.' : 'word'))[0].endMs).toBe(93_000);
  });

  it('根据播放时刻定位，静默间隔预取下一段', () => {
    const anchors = anchorsAt(4, 1210_000).map((anchor) => ({ ...anchor, endMs: anchor.startMs + 10_000 }));
    const chunks = chunkAnchors(anchors);
    expect(findCurrentChunkIndex([], 0)).toBe(-1);
    expect(findCurrentChunkIndex(chunks, -1)).toBe(0);
    expect(findCurrentChunkIndex(chunks, 1210_001)).toBe(1);
    expect(findCurrentChunkIndex(chunks, 1220_000)).toBe(2);
    expect(findCurrentChunkIndex(chunks, 4_000_000)).toBe(3);
    expect(buildPriorityOrder(6, 3)).toEqual([3, 4, 5, 2, 1, 0]);
    expect(buildPriorityOrder(3, -1)).toEqual([0, 1, 2]);
    expect(buildPriorityOrder(3, 99)).toEqual([2, 1, 0]);
    expect(buildPriorityOrder(0, 0)).toEqual([]);
  });

  it('提示词区分目标锚点和上下文，只包含简介前 500 字', () => {
    const anchors = anchorsAt(12, 22_500, (id) => id % 2 ? 'second.' : 'first');
    const video = { videoId: 'v', title: '原标题', author: '频道', shortDescription: '文'.repeat(501) };
    const prompt = buildTranslationPrompt(video, chunkAnchors(anchors, 90_000)[1]);
    const data = JSON.parse(prompt.userPrompt);
    expect(data.VIDEO).toEqual({ title: video.title, channel: video.author, description: '文'.repeat(500) });
    expect(data.CONTEXT_BEFORE.map(({ id }: CaptionAnchor) => id)).toEqual([0, 1, 2, 3]);
    expect(data.TARGET_ANCHORS.map(({ id }: CaptionAnchor) => id)).toEqual([4, 5, 6, 7]);
    expect(data.CONTEXT_AFTER.map(({ id }: CaptionAnchor) => id)).toEqual([8, 9, 10, 11]);
    expect(prompt.responseSchema.properties.items.items.required).toEqual(['i', 'z']);
  });
});
