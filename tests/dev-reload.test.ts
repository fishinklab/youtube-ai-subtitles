import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { startDevReload } from '../src/background/dev-reload';

const url = 'chrome-extension://test/build-meta.json';
const reload = vi.fn();
const read = vi.fn<typeof fetch>();
const meta = (buildId: string) => Response.json({ devReload: true, buildId });

beforeEach(() => {
  vi.useFakeTimers();
  read.mockReset().mockImplementation(async () => meta('a'));
  reload.mockClear();
  vi.stubGlobal('fetch', read);
  vi.stubGlobal('chrome', { runtime: {
    getManifest: () => ({}), getURL: (file: string) => 'chrome-extension://test/' + file, reload,
  } });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('商店安装时不读取文件', async () => {
  vi.spyOn(chrome.runtime, 'getManifest').mockReturnValue({ manifest_version: 3, name: 'test', version: '1', update_url: 'store' });
  startDevReload(() => false, 'a');
  await vi.advanceTimersByTimeAsync(6000);
  expect(read).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  ['文件缺失', new Response(null, { status: 404 })],
  ['开发开关关闭', Response.json({ devReload: false, buildId: 'a' })],
  ['版本号缺失', Response.json({ devReload: true })],
  ['版本号为空', meta(' ')],
] as const)('首次%s 时重试，不误重载', async (_, response) => {
  read.mockResolvedValueOnce(response);
  startDevReload(() => false, 'a');
  await vi.advanceTimersByTimeAsync(6000);
  expect(read).toHaveBeenCalledTimes(4);
  expect(reload).not.toHaveBeenCalled();
});

it('版本不变时每两秒绕过缓存检查', async () => {
  startDevReload(() => false, 'a');
  await vi.advanceTimersByTimeAsync(5999);
  expect(read.mock.calls).toEqual(Array(3).fill([url, { cache: 'no-store' }]));
  expect(reload).not.toHaveBeenCalled();
});

it('空闲时发现新版本立即重载一次并停止轮询', async () => {
  read.mockResolvedValueOnce(meta('a')).mockResolvedValueOnce(meta('b'));
  startDevReload(() => false, 'a');
  await vi.advanceTimersByTimeAsync(2000);
  expect(reload).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it.each([true, false])('翻译期间挂起，归零后重载（结束回调 %s）', async notify => {
  let active = true;
  read.mockResolvedValueOnce(meta('a')).mockResolvedValueOnce(meta('b'));
  const check = startDevReload(() => active, 'a');
  await vi.advanceTimersByTimeAsync(4000);
  check?.();
  expect(reload).not.toHaveBeenCalled();
  active = false;
  if (notify) check?.();
  else await vi.advanceTimersByTimeAsync(2000);
  check?.();
  expect(reload).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it('读取异常后继续按原版本检查', async () => {
  read.mockResolvedValueOnce(meta('a')).mockRejectedValueOnce(new Error('暂时不可读'))
    .mockResolvedValueOnce(meta('b'));
  startDevReload(() => false, 'a');
  await vi.advanceTimersByTimeAsync(2000);
  expect(reload).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(2000);
  expect(reload).toHaveBeenCalledTimes(1);
});

it.each([false, true])('休眠期间已构建新版，唤醒时立即检测，任务活跃为 %s', async active => {
  read.mockResolvedValueOnce(meta('b'));
  const check = startDevReload(() => active, 'a');
  await vi.advanceTimersByTimeAsync(0);
  expect(read).toHaveBeenCalledTimes(1);
  if (active) {
    expect(reload).not.toHaveBeenCalled();
    active = false;
    check?.();
  }
  expect(reload).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});
