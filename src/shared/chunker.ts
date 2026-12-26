import type { CaptionAnchor, CaptionChunk } from './types';

const BLOCK = { preferredMs: 210_000, maxMs: 240_000, preferredWords: 600, maxWords: 700 };
const FIRST = { preferredMs: 90_000, maxMs: 96_000, preferredWords: 250, maxWords: 260 };
const CONTEXT_WORDS = 100;

export function countWords(text: string): number {
  return text.match(/\S+/gu)?.length ?? 0;
}

export function endsSentence(text: string): boolean {
  return /[.!?。！？…][”’"'）)\]」』】]*\s*$/u.test(text);
}

function nearbyContext(anchors: CaptionAnchor[], boundary: number, direction: -1 | 1): CaptionAnchor[] {
  const context: CaptionAnchor[] = [];
  let words = 0;
  let sentences = 0;
  for (let index = boundary; index >= 0 && index < anchors.length; index += direction) {
    const anchor = anchors[index];
    // 向前取上下文时，上一条锚点的句末标点代表已经取完当前句。
    if (direction === -1 && context.length && endsSentence(anchor.text) && ++sentences === 2) break;
    words += countWords(anchor.text);
    if (context.length && words > CONTEXT_WORDS) break;
    context.push(anchor);
    if (direction === 1 && endsSentence(anchor.text) && ++sentences === 2) break;
  }
  return direction === -1 ? context.reverse() : context;
}

function findChunkEnd(anchors: CaptionAnchor[], start: number, limit: number, size: typeof BLOCK): number {
  let words = 0;
  let sentenceBreak = start;
  for (let end = start; end < limit; end++) {
    const anchor = anchors[end];
    words += countWords(anchor.text);
    const duration = anchor.endMs - anchors[start].startMs;
    if (end > start && (end - start >= 800 || duration > size.maxMs || words > size.maxWords)) {
      return sentenceBreak > start ? sentenceBreak : end;
    }
    if (endsSentence(anchor.text) && (duration >= size.preferredMs * 0.9 || words >= size.preferredWords * 0.9)) {
      sentenceBreak = end + 1;
    }
    if ((duration >= size.preferredMs || words >= size.preferredWords) && endsSentence(anchor.text)) {
      return end + 1;
    }
  }
  return limit;
}

export function chunkAnchors(anchors: CaptionAnchor[], currentTimeMs = 0, durationMs = 0): CaptionChunk[] {
  if (!anchors.length) return [];
  const whole = Math.max(durationMs, anchors.at(-1)!.endMs) <= 120_000
    && anchors.reduce((sum, anchor) => sum + countWords(anchor.text), 0) <= 320;

  const chunks: CaptionChunk[] = [];
  function appendChunk(start: number, end: number) {
    chunks.push({
      index: chunks.length,
      anchors: anchors.slice(start, end),
      contextBefore: nearbyContext(anchors, start - 1, -1),
      contextAfter: nearbyContext(anchors, end, 1),
      startMs: anchors[start].startMs,
      endMs: anchors[end - 1].endMs,
    });
  }

  function appendRange(start: number, limit: number) {
    while (start < limit) {
      const end = findChunkEnd(anchors, start, limit, BLOCK);
      appendChunk(start, end);
      start = end;
    }
  }
  if (whole) appendChunk(0, anchors.length);
  else {
    const first = findCurrentChunkIndex(anchors, currentTimeMs);
    const end = findChunkEnd(anchors, first, anchors.length, FIRST);
    appendRange(0, first);
    appendChunk(first, end);
    appendRange(end, anchors.length);
  }
  return chunks;
}

export function findCurrentChunkIndex(segments: readonly Pick<CaptionAnchor, 'endMs'>[], currentTimeMs: number): number {
  if (!segments.length) return -1;
  if (Number.isNaN(currentTimeMs)) return 0;

  // 两段之间的静默处优先选下一段。
  let low = 0;
  let high = segments.length - 1;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (segments[middle].endMs <= currentTimeMs) low = middle + 1;
    else high = middle;
  }
  return low;
}

export function buildPriorityOrder(total: number, currentIndex: number): number[] {
  if (total <= 0) return [];
  const current = Math.min(total - 1, Math.max(0, Math.trunc(currentIndex) || 0));
  return Array.from({ length: total }, (_, index) => {
    const next = current + index;
    return next < total ? next : total - 1 - index;
  });
}
