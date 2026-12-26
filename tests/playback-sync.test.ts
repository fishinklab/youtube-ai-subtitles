import { afterEach, expect, it, vi } from 'vitest';
import { SubtitleLayer } from '../src/content/subtitle-layer';

afterEach(() => vi.unstubAllGlobals());

// 不依赖 DOM 布局，直接驱动真实调度与查找逻辑。
function setup(native: boolean) {
  let callback: (now: number, meta: { mediaTime: number }) => void;
  const request = vi.fn(fn => { callback = fn; return 1; });
  const cancel = vi.fn();
  vi.stubGlobal('requestAnimationFrame', request);
  vi.stubGlobal('cancelAnimationFrame', cancel);
  const video = { currentTime: 1.96, paused: false, seeking: false, ended: false,
    ...(native ? { requestVideoFrameCallback: request, cancelVideoFrameCallback: cancel } : {}) };
  const line = { textContent: '', hidden: true, className: '' };
  const node = { attachShadow: () => node, querySelector: () => node, querySelectorAll: () => [line],
    style: { setProperty: vi.fn() }, classList: { toggle: vi.fn(), contains: () => false, remove: vi.fn() },
    setAttribute: vi.fn(), append: vi.fn() };
  vi.stubGlobal('document', { createElement: () => node, adoptedStyleSheets: [] });
  vi.stubGlobal('CSSStyleSheet', class { replaceSync() {} });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const layer = new SubtitleLayer();
  const target = Object.assign(new EventTarget(), video);
  const player = { ...node, querySelector: () => target } as unknown as HTMLElement;
  layer.attach(player);
  layer.setCues([0, 1].map(i => ({ startMs: i * 2000, endMs: (i + 1) * 2000, startId: i, endId: i, en: String(i), zh: '' })));
  layer.setState({ status: 'READY', mode: 'english', fromCache: false });
  return { video: target, layer, line, request, cancel, frame: () => callback };
}

it('按帧时间切句，暂停与拖动按播放位置重置，过期回调无效', () => {
  const { video, line, request, cancel, frame } = setup(true);
  frame()(0, { mediaTime: 2.01 });
  expect(line.textContent).toBe('1');
  const stale = frame();
  video.seeking = true;
  video.dispatchEvent(new Event('seeking'));
  expect(cancel).toHaveBeenCalled();
  expect(line.textContent).toBe('0');
  video.seeking = false;
  video.dispatchEvent(new Event('seeked'));
  stale(0, { mediaTime: 2.5 });
  expect(line.textContent).toBe('0');
  video.paused = true;
  video.dispatchEvent(new Event('pause'));
  expect(request).toHaveBeenCalledTimes(3);
});

it('不支持帧回调时仅播放中使用动画帧，恢复与变速重新调度', () => {
  const { video, line, request, frame } = setup(false);
  video.currentTime = 2.1;
  frame()(0, { mediaTime: 1 });
  expect(line.textContent).toBe('1');
  video.paused = true;
  video.dispatchEvent(new Event('pause'));
  expect(request).toHaveBeenCalledTimes(2);
  video.paused = false;
  video.dispatchEvent(new Event('play'));
  video.dispatchEvent(new Event('ratechange'));
  expect(request).toHaveBeenCalledTimes(4);
});

it('替换播放器后丢弃旧帧，单次渲染异常不会中断调度', () => {
  const { layer, video, frame, request, line } = setup(true);
  const stale = frame();
  const replacement = Object.assign(new EventTarget(), {
    currentTime: 0.1, paused: false, seeking: false, ended: false,
    requestVideoFrameCallback: request, cancelVideoFrameCallback: vi.fn(),
  });
  layer.attach({ querySelector: () => replacement, append: vi.fn(),
    classList: { contains: () => false, toggle: vi.fn() } } as unknown as HTMLElement);
  stale(0, { mediaTime: 2.1 });
  video.dispatchEvent(new Event('playing'));
  expect(line.textContent).toBe('0');
  expect(request).toHaveBeenCalledTimes(2);
  const current = frame();
  Object.defineProperty(line, 'textContent', { configurable: true, set: () => { throw Error('模拟异常'); } });
  expect(() => current(0, { mediaTime: 2.1 })).toThrow('模拟异常');
  expect(frame()).not.toBe(current);
});
