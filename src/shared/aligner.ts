import { countWords, endsSentence } from './chunker';
import { isRecord } from './json3-parser';
import type { CaptionAnchor, TranslatedCue } from './types';

interface CueSpan {
  start: number;
  end: number;
  en: string;
  zh: string;
}

function anchorCue(first: CaptionAnchor, last: CaptionAnchor, en: string, zh: string): TranslatedCue {
  return { ...(first.fixed && first === last && zh ? { fixed: true } : {}), startId: first.id, endId: last.id, startMs: first.startMs, endMs: last.endMs, en, zh };
}

// 校对允许大小写、标点、ASR 专名拼写变化。相邻字符对能兼容连字符与分词差异。
function matchesSource(text: string, en: string): boolean {
  const compact = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const a = compact(text), b = compact(en);
  if (a === b || a.length < 5 || !/[a-z]/u.test(a)) return true;
  const pairs = new Map<string, number>();
  for (let i = 1; i < a.length; i++) {
    const key = a.slice(i - 1, i + 1);
    pairs.set(key, (pairs.get(key) ?? 0) + 1);
  }
  let matches = 0;
  for (let i = 1; i < b.length; i++) {
    const key = b.slice(i - 1, i + 1);
    const count = pairs.get(key) ?? 0;
    if (count) {
      pairs.set(key, count - 1);
      matches++;
    }
  }
  return 2 * matches >= 0.65 * (a.length + b.length - 2);
}

export function alignTranslatedCues(items: readonly unknown[], anchors: CaptionAnchor[]) {
  const indexById = new Map(anchors.map(({ id }, index) => [id, index]));
  const spans: CueSpan[] = [];
  for (const item of items) {
    if (!isRecord(item)) continue;
    if ('i' in item || 'z' in item) {
      if (typeof item.i !== 'number' || !Number.isInteger(item.i) || typeof item.z !== 'string') continue;
      const start = indexById.get(item.i);
      const zh = item.z.trim();
      if (start === undefined || !zh) continue;
      const en = anchors[start].text.trim().replace(/\s+/gu, ' ')
        .replace(/^([a-z])(?=[a-z]*\b)/u, letter => letter.toUpperCase());
      if (en) spans.push({ start, end: start, en, zh });
      continue;
    }
    if (typeof item.startId !== 'number' || typeof item.endId !== 'number'
      || !Number.isInteger(item.startId) || !Number.isInteger(item.endId)
      || typeof item.en !== 'string' || typeof item.zh !== 'string') continue;
    const start = indexById.get(item.startId);
    const end = indexById.get(item.endId);
    const en = item.en.trim();
    const zh = item.zh.trim();
    if (start === undefined || end === undefined || !en || !zh) continue;
    if (anchors[start].fixed && (start !== end || !matchesSource(anchors[start].text, en))) continue;
    spans.push({ start: Math.min(start, end), end: Math.max(start, end), en, zh });
  }

  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  // 重试可能在已覆盖区间内重新断句。忽略完全包含的重复项，避免截短先到的译文。
  let furthest = -1;
  const distinctSpans = spans.filter(span => {
    if (span.end <= furthest) return false;
    furthest = span.end;
    return true;
  });
  const cues: TranslatedCue[] = [];
  let covered = 0;

  for (const [index, span] of distinctSpans.entries()) {
    const next = distinctSpans[index + 1];
    const last = next ? Math.min(span.end, next.start - 1) : span.end;
    const cue = anchorCue(anchors[span.start], anchors[last], span.en, span.zh);
    if (next) cue.endMs = Math.min(cue.endMs, anchors[next.start].startMs);
    if (cue.endMs <= cue.startMs) continue;
    covered += last - span.start + 1;
    cues.push(cue);
  }

  const coverage = anchors.length ? covered / anchors.length : 0;
  return { cues, coverage, needsRetry: coverage < 1 };
}

export function buildFallbackCues(anchors: CaptionAnchor[]): TranslatedCue[] {
  const cues: TranslatedCue[] = [];
  let start = 0;
  let words = 0;
  for (const [index, anchor] of anchors.entries()) {
    words += countWords(anchor.text);
    const next = anchors[index + 1];
    const elapsed = anchor.endMs - anchors[start].startMs;
    if (next && !endsSentence(anchor.text) && words < 12 && elapsed < 5_000
      && next.startMs - anchor.endMs < 1_000) continue;

    const en = anchors.slice(start, index + 1).map(({ text }) => text).join(' ')
      .replace(/\s+([,.;!?，。！？；：、])/gu, '$1').trim();
    if (en) cues.push(anchorCue(anchors[start], anchor, en, ''));
    start = index + 1;
    words = 0;
  }
  return cues;
}

export function fillUntranslatedGaps(cues: TranslatedCue[], anchors: CaptionAnchor[]): TranslatedCue[] {
  const indexById = new Map(anchors.map(({ id }, index) => [id, index]));
  const completed: TranslatedCue[] = [];
  let nextAnchor = 0;
  for (const cue of cues) {
    const start = indexById.get(cue.startId)!;
    const end = indexById.get(cue.endId)!;
    completed.push(...buildFallbackCues(anchors.slice(nextAnchor, start)), cue);
    nextAnchor = end + 1;
  }
  completed.push(...buildFallbackCues(anchors.slice(nextAnchor)));
  return mergeTranslatedCues(new Map([[0, completed]]));
}

export function mergeTranslatedCues(chunkCuesMap: ReadonlyMap<number, readonly TranslatedCue[]>): TranslatedCue[] {
  const ordered = Array.from(chunkCuesMap.values()).flat()
    .filter((cue) => Number.isFinite(cue.startMs) && Number.isFinite(cue.endMs) && cue.startMs < cue.endMs)
    .sort((a, b) => a.startMs - b.startMs || b.endMs - a.endMs)
    .filter((cue, index, sorted) => cue.startMs !== sorted[index - 1]?.startMs);
  return ordered.map((cue, index) => ({
    ...cue,
    endMs: Math.min(cue.endMs, ordered[index + 1]?.startMs ?? cue.endMs),
  }));
}
