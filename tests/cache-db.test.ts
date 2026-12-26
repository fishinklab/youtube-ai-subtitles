import { expect, it } from 'vitest';
import 'fake-indexeddb/auto';
import { deleteCachedTrack, getCachedTrack, listCachedTracks, putCachedTrack, trackCacheKey } from '../src/background/cache-db';

it('v5 主键隔离 v4 字幕', () => {
  const key = trackCacheKey('video', 'en', 'zh-CN');
  expect(key).toBe('video:en:zh-CN:v5');
  expect(new Set(['video:en:zh-CN:v4']).has(key)).toBe(false);
});


it('v5 旧记录按访问倒序展示，命中补齐元数据，单删不影响其他轨', async () => {
  const old = {
    id: '', videoId: 'a', sourceLang: 'en', targetLang: 'zh-CN',
    model: 'test', cues: [], createdAt: 123, lastAccessAt: 123,
  };
  await putCachedTrack(old);
  await putCachedTrack({ ...old, videoId: 'b' });
  const rows = await listCachedTracks();
  expect(rows.map(row => row.videoId)).toEqual(['b', 'a']);
  expect(rows[1]).toMatchObject({ title: 'YouTube 视频 (a)', completedAt: 123, cueCount: 0 });
  expect(rows[1]).not.toHaveProperty('cues');
  await getCachedTrack('a', 'en', 'zh-CN', { title: '标题', author: '频道' });
  expect(await listCachedTracks(1)).toMatchObject([{ videoId: 'a', title: '标题', author: '频道' }]);
  await deleteCachedTrack('a', 'en', 'zh-CN');
  expect(await getCachedTrack('a', 'en', 'zh-CN')).toBeUndefined();
  expect(await listCachedTracks()).toMatchObject([{ videoId: 'b' }]);
});

it('取消待写入的翻译不会覆盖原缓存', async () => {
  const track = {
    id: '', videoId: 'cancel', sourceLang: 'en', targetLang: 'zh-CN',
    model: 'old', cues: [], createdAt: 123, lastAccessAt: 123,
  };
  await putCachedTrack(track);
  const controller = new AbortController();
  const pending = putCachedTrack({ ...track, model: 'new' }, controller.signal);
  await Promise.resolve();
  controller.abort();
  await expect(pending).rejects.toBeDefined();
  expect(await getCachedTrack('cancel', 'en', 'zh-CN')).toMatchObject({ model: 'old' });
  await deleteCachedTrack('cancel', 'en', 'zh-CN');
});
