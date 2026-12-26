import { expect, it, vi } from 'vitest';
import { resumeVideo } from '../src/content/resume';

const video = { videoId: 'abc', title: '视频', author: '频道', shortDescription: '' };
const snapshot = { ok: true, sourceLang: 'en', state: { status: 'TRANSLATING', progressPercent: 32 }, cues: [{ zh: '字幕' }] };
const miss = { ok: false, message: '没有进行中的精翻任务。' };

it('检测视频优先认领并保留增量字幕，不读缓存或重新翻译', async () => {
  const send = vi.fn().mockResolvedValue(snapshot);
  const result = await resumeVideo(video, ['en'], 'id', send, () => true);
  expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'ATTACH_TRANSLATION', videoId: 'abc', sourceLang: 'en', requestId: 'id' });
  expect(result?.snapshot).toEqual(snapshot);
});

it('首选未命中时认领原生 CC 的其他语言', async () => {
  const send = vi.fn().mockResolvedValueOnce(miss).mockResolvedValue(snapshot);
  expect((await resumeVideo(video, ['fr'], 'id', send, () => true))?.sourceLang).toBe('en');
  expect(send.mock.calls[1][0]).toMatchObject({ type: 'ATTACH_TRANSLATION', sourceLang: undefined });
});

it('无正在执行任务时携带标题和频道补齐旧缓存', async () => {
  const track = { cues: snapshot.cues };
  const send = vi.fn().mockResolvedValueOnce(miss).mockResolvedValueOnce(miss).mockResolvedValue({ ok: true, track });
  expect((await resumeVideo(video, ['en'], 'id', send, () => true))?.track).toEqual(track);
  expect(send).toHaveBeenLastCalledWith({ type: 'GET_CACHED_TRACK', sourceLang: 'en', videoId: 'abc',
    targetLang: 'zh-CN', videoMeta: { title: '视频', author: '频道' } });
});

it('导航离开后忽略迟到的回包', async () => {
  const send = vi.fn().mockResolvedValue(miss);
  expect(await resumeVideo(video, ['en'], 'id', send, () => false)).toBeUndefined();
  expect(send).toHaveBeenCalledOnce();
});
