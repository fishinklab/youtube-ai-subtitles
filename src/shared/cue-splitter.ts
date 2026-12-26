import { intervals } from './anchor-splitter';
import type { CaptionAnchor, TranslatedCue } from './types';

export function cleanTrailingPunctuation(text: string): string {
  return text.replace(/[。，.,\s]+$/u, '');
}

const danglingEn = /^(a|an|the|to|of|in|on|at|for|with|and|or|but|because|that|which)$/iu;
const clause = /^(但是|因为|所以|如果|而且|然后|不过|同时)/u;
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });

function pausePositions(source: readonly CaptionAnchor[], size: number) {
  const counts = source.map(a => a.text.trim().split(/\s+/u).length);
  const total = counts.reduce((a, b) => a + b, 0);
  const positions = new Set<number>();
  let used = 0;
  for (let i = 1; i < source.length; i++) {
    used += counts[i - 1];
    if (source[i].startMs - source[i - 1].endMs > 300) positions.add(Math.round(size * used / total));
  }
  return positions;
}

// 只从合法边界选点。候选不足时减少段数，避免为了凑数切开短语。
function partition(tokens: string[], weights: number[], scores: Map<number, number>, min: number, cap: number, join: string) {
  const total = weights.reduce((a, b) => a + b);
  const cuts = [...scores.keys()];
  const result: string[] = [];
  let start = 0, used = 0;
  for (let i = 0; i < weights.length - 1; i++) {
    used += weights[i];
    const left = weights.length - i - 1;
    const ideal = tokens.length * used / total;
    let best = Infinity, end = -1;
    for (const j of cuts) {
      if (j < start + min || tokens.length - j < left * min) continue;
      const excess = Math.max(0, j - start - cap, tokens.length - j - left * cap);
      const score = Math.abs(j - ideal) + excess * 25 - scores.get(j)!;
      if (score < best) { best = score; end = j; }
    }
    if (end < 0) return;
    result.push(tokens.slice(start, end).join(join).trim());
    start = end;
  }
  result.push(tokens.slice(start).join(join).trim());
  return result.every(Boolean) ? result : undefined;
}

function chineseScores(chars: string[], source: readonly CaptionAnchor[]) {
  const pauses = pausePositions(source, chars.length);
  const scores = new Map<number, number>();
  let j = 0;
  for (const { segment } of segmenter.segment(chars.join(''))) {
    j += Array.from(segment).length;
    const next = chars[j];
    if (!next || /[。！？；，、,.!?;…」”》]/u.test(next)) continue;
    const prev = chars.slice(Math.max(0, j - 6), j).join('').replace(/[\s。！？；，、,.!?;]+$/u, '');
    if (/[的了把在和与及被给向对]$/u.test(prev) || clause.test(chars[j - 1] + next)) continue;
    const bonus = /[。！？；!?;]/u.test(chars[j - 1]) ? 24 : /[，,、]/u.test(chars[j - 1]) ? 17
      : clause.test(chars.slice(j, j + 2).join('')) ? 11 : pauses.has(j) ? 6
      : pauses.has(j - 1) || pauses.has(j + 1) ? 5 : 0;
    scores.set(j, bonus);
  }
  return scores;
}

function englishScores(words: string[], source: readonly CaptionAnchor[]) {
  const pauses = pausePositions(source, words.length);
  const scores = new Map<number, number>();
  for (let j = 1; j < words.length; j++) {
    const word = words[j - 1];
    if (danglingEn.test(word.replace(/^\p{P}+|\p{P}+$/gu, ''))) continue;
    scores.set(j, /[.!?]$/u.test(word) ? 4 : pauses.has(j) ? 3 : /[,;:]$/u.test(word) ? 2
      : /^(and|or|but|so|because|when|while|if|that|which)$/iu.test(words[j]) ? 1 : 0);
  }
  return scores;
}

// 用英文累计词数定位原始锚点。只在同一粗段内部插值，跨段时保留静音。
function anchoredTimes(cue: TranslatedCue, weights: number[], source: readonly CaptionAnchor[]) {
  const raw = intervals(cue.startMs, cue.endMs, weights, 1);
  if (source.length < 2) return raw;
  const counts = source.map(a => a.text.trim().split(/\s+/u).length);
  const total = counts.reduce((a, b) => a + b);
  const spoken = weights.reduce((a, b) => a + b);
  if (total < weights.length) return raw;
  let index = 0, before = 0, used = 0, consumed = 0;
  let startMs = cue.startMs;
  const times = weights.map((weight, i) => {
    used += weight;
    const boundary = Math.min(total - weights.length + i + 1, Math.max(consumed + 1, Math.round(total * used / spoken)));
    consumed = boundary;
    while (before + counts[index] < boundary) before += counts[index++];
    const anchor = source[index];
    const exact = boundary === before + counts[index];
    const endMs = exact ? anchor.endMs : anchor.startMs +
      Math.round((anchor.endMs - anchor.startMs) * (boundary - before) / counts[index]);
    const part = { startMs, endMs };
    startMs = exact ? source[index + 1]?.startMs ?? endMs : endMs;
    return part;
  });
  return times.every(t => t.startMs < t.endMs && t.startMs >= cue.startMs && t.endMs <= cue.endMs) ? times : raw;
}

function splitCue(cue: TranslatedCue, source: readonly CaptionAnchor[]): TranslatedCue[] {
  // 已校验的单条原声不能按译文字数插值。
  if (cue.fixed) return [cue];
  const duration = cue.endMs - cue.startMs;
  const chars = Array.from(cue.zh.trim().replace(/\s+/gu, ' '));
  const words = cue.en.match(/\S+/gu) ?? [];
  if (duration < 1800 || (chars.length <= 20 && words.length <= 16 && duration <= 4500)) return [cue];

  const desired = Math.max(Math.ceil(chars.length / 20), Math.ceil(words.length / 12), Math.ceil(duration / 4000));
  const zhScores = chineseScores(chars, source);
  const enScores = englishScores(words, source);
  const max = Math.min(desired, Math.floor(duration / 900), words.length ? enScores.size + 1 : desired,
    chars.length ? Math.floor(chars.length / 5) : desired);
  for (let count = max; count >= 2; count--) {
    const equal = Array(count).fill(1);
    const zh = chars.length ? partition(chars, equal, zhScores, 5, 20, '') : [];
    if (!zh) continue;
    const lengths = zh.map(s => Array.from(s).length);
    // 两种语言的整句边界一致时优先逐句配对，避免词数差异让英文跨句。
    const sentences = cue.en.trim().split(/(?<=[.!?])\s+/u);
    const paired = sentences.length === count && zh.slice(0, -1).every(s => /[。！？]$/u.test(s))
      && sentences.every(s => s.split(/\s+/u).length <= 16)
      && sentences.slice(0, -1).every(s => !danglingEn.test(s.split(/\s+/u).at(-1)!.slice(0, -1)));
    const en = paired ? sentences : words.length ? partition(words, lengths.length ? lengths : equal, enScores, 1, 16, ' ') : [];
    if (!en) continue;
    const weights = words.length ? en.map(s => s.split(/\s+/u).length) : lengths;
    const times = anchoredTimes(cue, weights, source);
    return times.map((time, i) => {
      const anchors = source.filter(a => a.startMs < time.endMs && a.endMs > time.startMs);
      return { ...cue, ...time, startId: anchors[0]?.id ?? cue.startId,
        endId: anchors.at(-1)?.id ?? cue.endId, zh: zh[i] ?? '', en: en[i] ?? '', fixed: true };
    });
  }
  return [cue];
}

function lengthOf(text: string) {
  return Array.from(text.replace(/[\p{P}\s]/gu, '')).length;
}

export function mergeOrphanTails(cues: readonly TranslatedCue[]): TranslatedCue[] {
  const result = [...cues];
  for (let i = 0; i < result.length; i++) {
    const cue = result[i];
    const size = lengthOf(cue.zh);
    if (!size || size >= 5 || cue.endMs - cue.startMs >= 1200) continue;
    const [match] = [i - 1, i + 1].flatMap(j => {
      const a = result[j], n = a && lengthOf(a.zh);
      if (!n || n + size > 22) return [];
      const gap = j < i ? cue.startMs - a.endMs : a.startMs - cue.endMs;
      return gap >= 0 && gap <= 500 ? [{ j, gap, n }] : [];
    }).sort((a, b) => a.gap - b.gap || a.n - b.n);
    if (!match) continue;
    const index = Math.min(i, match.j);
    const a = result[index], b = result[index + 1];
    result.splice(index, 2, { ...a, fixed: true, endId: b.endId, endMs: b.endMs,
      en: [a.en, b.en].filter(Boolean).join(' '), zh: a.zh + b.zh });
    i = index - 1;
  }
  return result;
}

export function splitCueSegments(cues: readonly TranslatedCue[], anchors: readonly CaptionAnchor[] = []): TranslatedCue[] {
  const positions = new Map(anchors.map((a, i) => [a.id, i]));
  return cues.flatMap(cue => {
    const start = positions.get(cue.startId);
    const end = positions.get(cue.endId);
    const source = start === undefined || end === undefined ? [] : anchors.slice(start, end + 1);
    return splitCue(cue, source);
  }).map(cue => ({ ...cue, zh: cleanTrailingPunctuation(cue.zh) }));
}

export function splitLongCues(cues: readonly TranslatedCue[], anchors: readonly CaptionAnchor[] = []): TranslatedCue[] {
  return mergeOrphanTails(splitCueSegments(cues, anchors));
}
