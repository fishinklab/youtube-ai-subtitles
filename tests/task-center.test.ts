import 'fake-indexeddb/auto';
import { afterEach, expect, it, vi } from 'vitest';
import { createBadge, createTaskPublisher } from '../src/background/task-center';
import { TASK_CENTER_STORAGE_KEY, type BackgroundRequest, type TaskItem } from '../src/shared/types';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('徽标按活跃数显示，批次含成功时亮六秒，新任务覆盖旧计时器', () => {
  vi.useFakeTimers();
  const action = { setBadgeText: vi.fn(), setBadgeBackgroundColor: vi.fn(), setBadgeTextColor: vi.fn() };
  const badge = createBadge(action as unknown as typeof chrome.action);
  badge(2, false);
  expect(action.setBadgeText).toHaveBeenLastCalledWith({ text: '2' });
  expect(action.setBadgeBackgroundColor).toHaveBeenCalledWith({ color: '#0f766e' });
  expect(action.setBadgeTextColor).toHaveBeenCalledWith({ color: '#ffffff' });
  badge(1, true);
  badge(0, false);
  vi.advanceTimersByTime(5999);
  expect(action.setBadgeText).toHaveBeenLastCalledWith({ text: '✓' });
  vi.advanceTimersByTime(1);
  expect(action.setBadgeText).toHaveBeenLastCalledWith({ text: '' });
  badge(1, false);
  badge(0, true);
  badge(1, false);
  vi.advanceTimersByTime(6000);
  expect(action.setBadgeText).toHaveBeenLastCalledWith({ text: '1' });
  badge(0, false);
  expect(action.setBadgeText).toHaveBeenLastCalledWith({ text: '' });
});

it('进度取四百毫秒内最新值，取消立即落盘且不会被旧进度覆盖', () => {
  vi.useFakeTimers();
  const set = vi.fn(async () => {});
  const publish = createTaskPublisher({ set } as unknown as chrome.storage.StorageArea, vi.fn());
  const update = (progressPercent: number) => publish([{ progressPercent } as TaskItem], false, false);
  update(10);
  vi.advanceTimersByTime(399);
  update(20);
  expect(set).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(set).toHaveBeenCalledWith({ [TASK_CENTER_STORAGE_KEY]: [{ progressPercent: 20 }] });
  update(30);
  publish([], true, false);
  vi.advanceTimersByTime(400);
  expect(set).toHaveBeenCalledTimes(2);
  expect(set).toHaveBeenLastCalledWith({ [TASK_CENTER_STORAGE_KEY]: [] });
});

it('后台启动恢复排队任务并持久化，跳转只激活准确匹配的视频', async () => {
  const addListener = vi.fn<typeof chrome.runtime.onMessage.addListener>();
  const tabs = {
    query: vi.fn(async () => [{ id: 3, windowId: 7, url: 'https://www.youtube.com/watch?t=30&v=abc' }]),
    update: vi.fn(), create: vi.fn(),
  };
  const windows = { update: vi.fn() };
  const saved = [{ id: 'abc:en:zh-CN:v5', videoId: 'abc', sourceLang: 'en', status: 'queued' }];
  const set = vi.fn(async () => {});
  vi.stubGlobal('chrome', {
    runtime: { getManifest: () => ({ update_url: 'store' }), id: 'test', onMessage: { addListener } }, tabs, windows,
    action: { setBadgeText: vi.fn() },
    storage: { local: { get: async () => ({ [TASK_CENTER_STORAGE_KEY]: saved }), set } },
  });
  vi.resetModules();
  await import('../src/background/index');
  const send = (request: BackgroundRequest) => new Promise(resolve => {
    addListener.mock.calls[0][0](request, { id: 'test' }, resolve);
  });
  expect(await send({ type: 'GET_TASK_CENTER' })).toMatchObject({ ok: true, tasks: [{ status: 'failed' }] });
  expect(set).toHaveBeenCalledWith({ [TASK_CENTER_STORAGE_KEY]: [expect.objectContaining({ status: 'failed' })] });
  expect(await send({ type: 'RETRY_TASK', videoId: 'abc', sourceLang: 'en' })).toMatchObject({ ok: false });
  await send({ type: 'OPEN_VIDEO_TAB', videoId: 'abc' });
  expect(tabs.query).toHaveBeenCalledWith({ url: 'https://www.youtube.com/*' });
  expect(tabs.update).toHaveBeenCalledWith(3, { active: true });
  expect(windows.update).toHaveBeenCalledWith(7, { focused: true });
  await send({ type: 'OPEN_VIDEO_TAB', videoId: 'ab' });
  expect(tabs.create).toHaveBeenCalledExactlyOnceWith({ url: 'https://www.youtube.com/watch?v=ab' });
});
