import { isRecord, speechDuration } from '../shared/json3-parser';
import type { Json3Document } from '../shared/types';

export const PANEL_ID = 'PAmodern_transcript_view';

// 同页切换视频会更换 watch 数据。只读当前视频已有的转写面板参数。
export function transcriptParams(data: unknown, videoId: string): string | undefined {
  if (!isRecord(data)) return;
  const endpoint = data.currentVideoEndpoint;
  if (!isRecord(endpoint) || !isRecord(endpoint.watchEndpoint) || endpoint.watchEndpoint.videoId !== videoId) return;
  const pending: unknown[] = [data.contents, data.engagementPanels];
  const seen = new Set<object>();
  while (pending.length && seen.size < 50_000) {
    const node = pending.pop();
    if (typeof node !== 'object' || !node || seen.has(node)) continue;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const child of node) pending.push(child);
      continue;
    }
    if (!isRecord(node)) continue;
    const { contentSourcePanelIdentifier: panel, globalConfiguration: config } = node;
    if (isRecord(panel) && panel.tag === PANEL_ID && isRecord(config) && typeof config.params === 'string') {
      return config.params;
    }
    for (const child of Object.values(node)) if (Array.isArray(child) || isRecord(child)) pending.push(child);
  }
}

function field(value: unknown, ...keys: string[]): unknown {
  for (const key of keys) value = isRecord(value) ? value[key] : undefined;
  return value;
}

function ms(value: unknown): number | undefined {
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0) return n;
}

// 现代面板的精确区间在独立同步表内。章节标题也占一行，不能按过滤后的序号配对。
function syncTable(payload: unknown) {
  const table = new Map<string, Record<string, unknown>>();
  const mutations = field(payload, 'frameworkUpdates', 'entityBatchUpdate', 'mutations');
  for (const mutation of Array.isArray(mutations) ? mutations : []) {
    const sections = field(mutation, 'payload', 'timedMarkersListSyncEntity', 'timedListData', 'sections');
    for (const section of Array.isArray(sections) ? sections : []) {
      const list = field(section, 'timedSyncDataList');
      for (const entry of Array.isArray(list) ? list : []) {
        if (isRecord(entry) && typeof entry.syncItemId === 'string') table.set(entry.syncItemId, entry);
      }
    }
  }
  return table;
}

export function transcriptJson3(payload: unknown, videoId: string, durationSeconds: number): Json3Document | undefined {
  const sections = field(payload, 'content', 'engagementPanelSectionListRenderer', 'content', 'sectionListRenderer', 'contents');
  if (!Array.isArray(sections)) return;
  const table = syncTable(payload);
  const segments: { start: number; end?: number; text: string }[] = [];
  for (const [sectionIndex, section] of sections.entries()) {
    const rows = field(section, 'itemSectionRenderer', 'contents');
    if (!Array.isArray(rows)) continue;
    for (const [rowIndex, row] of rows.entries()) {
      const marker = field(row, 'macroMarkersPanelItemViewModel');
      const watch = field(marker, 'onTap', 'innertubeCommand', 'watchEndpoint');
      const items = field(marker, 'item', 'timelineItemViewModel', 'contentItems');
      if (!Array.isArray(items) || !isRecord(watch) || watch.videoId !== videoId) continue;
      const models = items.map(item => field(item, 'transcriptSegmentViewModel')).filter(isRecord);
      const text = models.map(model => model.simpleText).filter(value => typeof value === 'string').join(' ').trim();
      if (!text) continue;
      const index = ms(field(marker, 'index')) ?? rowIndex;
      const entry = table.get(`timeline_view_sync_item${sectionIndex}_${index}`);
      const jump = typeof watch.startTimeSeconds === 'number' ? ms(Math.round(watch.startTimeSeconds * 1000)) : undefined;
      const syncStart = ms(entry?.videoTimeMs);
      const matched = syncStart !== undefined && (jump === undefined || Math.abs(syncStart - jump) < 1000);
      const start = ms(models[0].startMs) ?? ms(watch.startMs) ?? (matched ? syncStart : jump);
      const end = ms(models.at(-1)?.endMs) ?? ms(watch.endMs) ?? (matched ? ms(entry?.endTimeMs) : undefined);
      if (start !== undefined) segments.push({ start, end, text });
    }
  }
  const duration = ms(Math.round(durationSeconds * 1000));
  const events = segments.map(({ start, end, text }, i) => {
    const next = segments[i + 1]?.start;
    const limit = Math.min(end && end > start ? end : Infinity, next && next > start ? next : Infinity,
      duration && duration > start ? duration : Infinity);
    // 同步表的结束点常等于下一行起点，可能含静音。
    const dDurationMs = speechDuration(text, limit - start);
    return { tStartMs: start, dDurationMs, segs: [{ utf8: text }] };
  });
  if (events.length) return { events };
}
