import { endsSentence } from './chunker';
import type { CaptionAnchor } from './types';

// 用累计权重取整，避免逐段舍入导致末尾漂移。
export function intervals(start: number, end: number, weights: number[], minimum: number) {
  const total = weights.reduce((a, b) => a + b, 0);
  let used = 0;
  let cursor = start;
  return weights.map((weight, i) => {
    used += weight;
    const startMs = cursor;
    const ideal = start + Math.round((end - start) * used / total);
    cursor = Math.min(end - minimum * (weights.length - i - 1), Math.max(cursor + minimum, ideal));
    return { startMs, endMs: cursor };
  });
}

// 给后续各段预留足够的词，按累计比例在附近寻找自然语停。
export function splitWords(words: string[], weights: number[], limit: number): string[] {
  const total = weights.reduce((a, b) => a + b, 0);
  const cap = Math.max(limit, Math.ceil(words.length / weights.length));
  let used = 0;
  let start = 0;
  return weights.map((weight, i) => {
    used += weight;
    const left = weights.length - i - 1;
    const ideal = words.length * used / total;
    const low = Math.max(start + 1, words.length - left * cap);
    const high = Math.min(words.length - left, start + cap);
    let end = low;
    let best = Infinity;
    for (let j = low; j <= high; j++) {
      const bonus = endsSentence(words[j - 1]) ? 4 : /[,;:]$/u.test(words[j - 1]) ? 2
        : /^(and|or|but|so|because|when|while|if|that|which)$/iu.test(words[j] ?? '') ? 1 : 0;
      const score = Math.abs(j - ideal) - bonus;
      if (score < best) { best = score; end = j; }
    }
    const part = words.slice(start, end).join(' ');
    start = end;
    return part;
  });
}

export function splitLongAnchors(anchors: readonly CaptionAnchor[]): CaptionAnchor[] {
  const output: CaptionAnchor[] = [];
  for (const anchor of anchors) {
    const duration = anchor.endMs - anchor.startMs;
    const words = anchor.text.trim().split(/\s+/u);
    const count = Math.min(words.length, duration, Math.max(Math.ceil(duration / 4000), Math.ceil(words.length / 10)));
    if ((duration <= 5000 && words.length <= 15) || count < 2) {
      output.push({ ...anchor, id: output.length });
      continue;
    }
    const parts = splitWords(words, Array(count).fill(1), Math.min(12, Math.floor(5000 * words.length / duration)));
    const times = intervals(anchor.startMs, anchor.endMs, parts.map(p => p.split(' ').length), 1);
    parts.forEach((text, i) => output.push({ id: output.length, text, ...times[i] }));
  }
  return output;
}

// 先按原轨断句，再让模型逐条翻译。每条的边界都取自其首尾词，
// 不把模型返回的序号当作已经对齐的证据，也不按译文字数重排时间。
export function translationUnits(anchors: readonly CaptionAnchor[], durationMs = 0): CaptionAnchor[] {
  // 滚动字幕的最后一个词可能带有超过片尾的显示时长。
  const input = splitLongAnchors(anchors);
  const tail = input.at(-1);
  const end = Math.round(durationMs);
  if (tail && end > tail.startMs && end < tail.endMs) tail.endMs = end;
  const cost = new Float64Array(input.length + 1);
  const next = new Uint32Array(input.length);
  for (let i = input.length - 1; i >= 0; i--) {
    cost[i] = Infinity;
    let words = 0, skipped = 0;
    for (let j = i; j < input.length; j++) {
      const last = input[j];
      const after = input[j + 1];
      words += last.text.split(/\s+/u).length;
      const duration = last.endMs - input[i].startMs;
      if (j > i && (words > 12 || duration > 3900)) break;
      const gap = after ? after.startMs - last.endMs : 0;
      const stop = !after || gap >= 600 || endsSentence(last.text);
      const pause = /[,;:，；：]$/u.test(last.text) || gap >= 220;
      const strong = /^(but|because|while|then|however|now|today|despite|instead|though|although|even|thanks|whenever|when|if|it's|without)$/iu.test(after?.text ?? '')
        || /^(is|are|do|does|can|would|will) (it|we|you|they|he|she|there)$/iu.test(after?.text + ' ' + input[j + 2]?.text)
        || /^(it|we|you|they|this|i|he|she|there) (is|was|are|will|would|can|could|has|have|had|want)$/iu.test(after?.text + ' ' + input[j + 2]?.text);
      const clause = /^(and|or|so|when|if|that|which|it's|we|you|with|to|by|for|from|in|on|like|your|let|how|where)$/iu.test(after?.text ?? '');
      const dangling = /^\d+([.,]\d+)?$/u.test(last.text) || /^(a|an|the|and|or|with|to|by|for|from|of|in|on|your|that|its|when|if|will|can|is|because|then|but|either|also|fully|first|easy|my|how|where)$/iu.test(last.text);
      const score = cost[j + 1] + skipped + 1 + ((duration - 2300) / 1150) ** 2 + ((words - 7) / 3) ** 2
        + (duration < 900 ? 4 : 0) + (stop ? 0 : dangling ? 6 : pause || strong ? -1 : clause ? 0.5 : 2);
      if (score < cost[i]) {
        next[i] = j + 1;
        cost[i] = score;
      }
      if (stop) break;
      if (strong && !dangling) skipped += 5;
    }
  }
  const units: CaptionAnchor[] = [];
  for (let i = 0; i < input.length; i = next[i]) {
    units.push({
      id: units.length, startMs: input[i].startMs, endMs: input[next[i] - 1].endMs,
      text: input.slice(i, next[i]).map(a => a.text).join(' ').replace(/\s+([,.;!?，。！？；：、])/gu, '$1'),
      fixed: true,
    });
  }
  return units;
}
