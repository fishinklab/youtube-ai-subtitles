import type { CachedTrack, CompletedTrackSummary, VideoMeta } from '../shared/types';

const DATABASE = 'yt_ai_subtitles_v1';
const TRACKS = 'tracks';
const LAST_ACCESS = 'lastAccessAt';
const CACHE_SCHEMA_VERSION = 'v5';
const MAX_TRACKS = 500;
let databasePromise: Promise<IDBDatabase> | undefined;

export function trackCacheKey(videoId: string, sourceLang: string, targetLang: string): string {
  return `${videoId}:${sourceLang}:${targetLang}:${CACHE_SCHEMA_VERSION}`;
}

function openDatabase(): Promise<IDBDatabase> {
  if (databasePromise) return databasePromise;
  databasePromise = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(TRACKS, { keyPath: 'id' })
        .createIndex(LAST_ACCESS, LAST_ACCESS);
    };
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => {
        database.close();
        databasePromise = undefined;
      };
      database.onclose = () => { databasePromise = undefined; };
      resolve(database);
    };
    request.onerror = () => reject(request.error);
  }).catch((error: unknown) => {
    databasePromise = undefined;
    throw error;
  });
  return databasePromise;
}

function resultOf<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function withTracks<T>(
  mode: IDBTransactionMode, operation: (store: IDBObjectStore) => Promise<T>, signal?: AbortSignal,
): Promise<T> {
  const database = await openDatabase();
  signal?.throwIfAborted();
  const transaction = database.transaction(TRACKS, mode);
  const abort = () => {
    try { transaction.abort(); } catch { /* 事务已经提交。 */ }
  };
  signal?.addEventListener('abort', abort, { once: true });
  const committed = new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error('字幕缓存操作已中止。'));
  });
  try {
    const [result] = await Promise.all([operation(transaction.objectStore(TRACKS)), committed]);
    return result;
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}

async function nextAccessTime(store: IDBObjectStore): Promise<number> {
  const latest = await resultOf(store.index(LAST_ACCESS).openKeyCursor(null, 'prev'));
  // 同一毫秒的连续访问也有确定的先后次序。
  return Math.max(Date.now(), latest ? Number(latest.key) + 1 : 0);
}

function evictOldest(store: IDBObjectStore, count: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = store.index(LAST_ACCESS).openKeyCursor();
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return resolve();
      store.delete(cursor.primaryKey);
      if (--count === 0) resolve();
      else cursor.continue();
    };
  });
}

export function getCachedTrack(videoId: string, sourceLang: string, targetLang: string, videoMeta?: Partial<Pick<VideoMeta, 'title' | 'author'>>): Promise<CachedTrack | undefined> {
  return withTracks('readwrite', async (store) => {
    const track: CachedTrack | undefined = await resultOf(store.get(trackCacheKey(videoId, sourceLang, targetLang)));
    if (!track) return;
    if (!track.videoTitle && videoMeta?.title) track.videoTitle = videoMeta.title;
    if (!track.author && videoMeta?.author) track.author = videoMeta.author;
    track.lastAccessAt = await nextAccessTime(store);
    await resultOf(store.put(track));
    return track;
  });
}

export function putCachedTrack(track: CachedTrack, signal?: AbortSignal): Promise<void> {
  return withTracks('readwrite', async (store) => {
    await resultOf(store.put({
      ...track,
      id: trackCacheKey(track.videoId, track.sourceLang, track.targetLang),
      lastAccessAt: await nextAccessTime(store),
    }));
    const count = await resultOf(store.count());
    if (count > MAX_TRACKS) await evictOldest(store, count - MAX_TRACKS);
  }, signal);
}

export function getCacheStats(): Promise<{ count: number }> {
  return withTracks('readonly', (store) => new Promise((resolve, reject) => {
    const videos = new Set<string>();
    const request = store.openKeyCursor();
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return resolve({ count: videos.size });
      // 主键以视频 ID 开头。同一视频缓存了多个语言轨时只计一次。
      const key = String(cursor.primaryKey);
      if (key.endsWith(':' + CACHE_SCHEMA_VERSION)) videos.add(key.split(':', 1)[0]);
      cursor.continue();
    };
  }));
}

export function clearCache(): Promise<void> {
  return withTracks('readwrite', async (store) => { await resultOf(store.clear()); });
}

export function listCachedTracks(limit = MAX_TRACKS): Promise<CompletedTrackSummary[]> {
  return withTracks('readonly', (store) => new Promise((resolve, reject) => {
    const rows: CompletedTrackSummary[] = [];
    const request = store.index(LAST_ACCESS).openCursor(null, 'prev');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor || rows.length >= limit) return resolve(rows);
      if (String(cursor.primaryKey).endsWith(':' + CACHE_SCHEMA_VERSION)) {
        const track: CachedTrack = cursor.value;
        const { id, videoId, sourceLang, targetLang, model, lastAccessAt } = track;
        rows.push({
          id, videoId, sourceLang, targetLang, model, lastAccessAt,
          title: track.videoTitle || `YouTube 视频 (${videoId})`, author: track.author ?? '',
          cueCount: track.cues.length, completedAt: track.completedAt ?? track.createdAt,
        });
      }
      cursor.continue();
    };
  }));
}

export function deleteCachedTrack(videoId: string, sourceLang: string, targetLang: string): Promise<void> {
  return withTracks('readwrite', async store => {
    await resultOf(store.delete(trackCacheKey(videoId, sourceLang, targetLang)));
  });
}
