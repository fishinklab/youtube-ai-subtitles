import { decodeHTML } from 'entities';
import type { CaptionAnchor, Json3Document } from './types';

const soundNote = /\[(?:music|applause|clapping|laughter|laughs?|cheering|cheers?)\s*\]/gi;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isJson3Document(value: unknown): value is Json3Document {
  return isRecord(value) && Array.isArray(value.events);
}

function cleanText(text: string): string {
  return decodeHTML(text).replace(soundNote, '').replace(/\s+/gu, ' ').trim();
}

function milliseconds(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value < Number.MAX_SAFE_INTEGER) {
    return value;
  }
}

interface Candidate {
  startMs: number;
  endMs?: number;
  text: string;
}

function eventCandidates(event: unknown): Candidate[] {
  if (!isRecord(event) || !Array.isArray(event.segs)) return [];
  const eventStart = milliseconds(event.tStartMs);
  if (eventStart === undefined) return [];

  const groups = new Map<number, string>();
  let offsetMs = 0;
  for (const segment of event.segs) {
    if (!isRecord(segment) || typeof segment.utf8 !== 'string') continue;
    offsetMs = milliseconds(segment.tOffsetMs) ?? offsetMs;
    groups.set(offsetMs, (groups.get(offsetMs) ?? '') + segment.utf8);
  }

  const sortedGroups = [...groups].sort(([a], [b]) => a - b);
  if (!cleanText(sortedGroups.map(([, text]) => text).join(''))) return [];

  const durationMs = milliseconds(event.dDurationMs);
  const eventEnd = durationMs ? Math.min(eventStart + durationMs, Number.MAX_SAFE_INTEGER) : undefined;
  return sortedGroups.flatMap(([offset, rawText], index) => {
    const startMs = eventStart + offset;
    if (milliseconds(startMs) === undefined || (eventEnd !== undefined && startMs >= eventEnd)) return [];

    const text = cleanText(rawText);
    if (!text) return [];

    const nextOffset = sortedGroups[index + 1]?.[0];
    const nextStart = nextOffset === undefined ? undefined : milliseconds(eventStart + nextOffset);
    const endMs = nextStart === undefined ? eventEnd : Math.min(nextStart, eventEnd ?? nextStart);
    return [{ startMs, endMs, text }];
  });
}

// 仅约束缺少可靠结束点的英文段落，按每秒 2.5 词估算，允许正常语速波动。
export function speechDuration(text: string, available: number): number {
  const estimate = Math.max(800, text.split(/\s+/u).length * 400);
  if (!Number.isFinite(available)) return estimate;
  return /[a-z]/i.test(text) && !/\p{Script=Han}/u.test(text) && available > estimate + 1800 ? estimate : available;
}

export function parseJson3(document: unknown): CaptionAnchor[] {
  if (!isJson3Document(document)) return [];

  const candidates = document.events.flatMap(eventCandidates).sort((a, b) => a.startMs - b.startMs);
  const anchors: CaptionAnchor[] = [];
  for (let index = 0; index < candidates.length;) {
    const startMs = candidates[index].startMs;
    const texts = new Set<string>();
    let endMs: number | undefined;

    // 不同字幕窗口可能共享毫秒起点，合并同一时刻的文本。
    do {
      const candidate = candidates[index++];
      texts.add(candidate.text);
      if (candidate.endMs !== undefined) {
        endMs = Math.max(endMs ?? candidate.endMs, candidate.endMs);
      }
    } while (candidates[index]?.startMs === startMs);

    const nextStart = candidates[index]?.startMs;
    const text = [...texts].join(' ');
    let boundedEnd = Math.min(endMs ?? nextStart ?? startMs + 1, nextStart ?? Number.MAX_SAFE_INTEGER);
    // 未声明时长的事件不能把长静音当作语音。显式词级时序和人工字幕保持原样。
    if (endMs === undefined) boundedEnd = startMs + speechDuration(text, boundedEnd - startMs);
    anchors.push({ id: anchors.length, startMs, endMs: boundedEnd, text });
  }
  return anchors;
}
