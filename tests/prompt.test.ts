import { expect, it } from 'vitest';
import { buildTranslationPrompt } from '../src/shared/prompt';

it('仅标出超过 300ms 的停顿，不改变编号、原始时间与正文', () => {
  const anchors = [12, 412, 813].map((startMs, i) => ({ id: 10 + i, startMs, endMs: startMs + 100, text: 'word' }));
  const original = structuredClone(anchors);
  const prompt = buildTranslationPrompt({ videoId: 'v', title: '', author: '', shortDescription: '' },
    { anchors, contextBefore: [], contextAfter: [], index: 0, startMs: 12, endMs: 913 });
  expect(JSON.parse(prompt.userPrompt).TARGET_ANCHORS).toEqual([
    { id: 10, text: 'word' }, { id: 11, text: 'word' }, { id: 12, text: 'word', pauseBeforeMs: 301 },
  ]);
  expect(anchors).toEqual(original);
  expect(prompt.systemInstruction).toContain('无需输出英文原文');
  expect(prompt.responseSchema.properties.items.items.properties).toEqual({ i: { type: 'INTEGER' }, z: { type: 'STRING' } });
  const size = (item: object) => new TextEncoder().encode(JSON.stringify(item)).length;
  expect(size({ i: 10, z: '词语' })).toBeLessThan(size({ startId: 10, endId: 10, en: 'word', zh: '词语' }) / 2);
});
