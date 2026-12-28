import { afterEach, expect, it, vi } from 'vitest';
import { DEFAULT_PREFERENCES } from '../src/content/subtitle-lookup';
import { capturingAttribute, SubtitleLayer } from '../src/content/subtitle-layer';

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
  const attributes = new Set<string>();
  const reset = new EventTarget();
  const save = vi.fn();
  const node = Object.assign(new EventTarget(), { attachShadow: () => node,
    querySelector: (selector: string) => selector === '.reset-pos' ? reset : node,
    clientWidth: 1280, clientHeight: 720, offsetHeight: 90, matches: () => false, setPointerCapture: vi.fn(), querySelectorAll: () => [line],
    style: { setProperty: vi.fn() }, classList: { add: vi.fn(), toggle: vi.fn(), contains: () => false, remove: vi.fn() },
    toggleAttribute: (name: string, on: boolean) => on ? attributes.add(name) : attributes.delete(name),
    removeAttribute: (name: string) => attributes.delete(name),
    setAttribute: vi.fn(), append: vi.fn() });
  vi.stubGlobal('document', { createElement: () => node, adoptedStyleSheets: [] });
  vi.stubGlobal('CSSStyleSheet', class { css = ''; replaceSync(css: string) { this.css = css; } });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const layer = new SubtitleLayer(save);
  const target = Object.assign(new EventTarget(), video);
  const player = { ...node, querySelector: () => target } as unknown as HTMLElement;
  layer.attach(player);
  layer.setCues([0, 1].map(i => ({ startMs: i * 2000, endMs: (i + 1) * 2000, startId: i, endId: i, en: String(i), zh: '' })));
  layer.setState({ status: 'READY', mode: 'english', fromCache: false });
  return { node, save, reset, attributes, player, video: target, layer, line, request, cancel, frame: () => callback };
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
  layer.attach({ toggleAttribute: vi.fn(), querySelector: () => replacement, append: vi.fn(),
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

const activeAttribute = 'data-yt-ai-subtitles-active';
const streaming = { status: 'TRANSLATING', completed: 79, total: 100 } as const;

it('流式首批字幕到达后隐藏 CC，临时原版模式跨进度更新保持，恢复后可切换播放器', () => {
  const { layer, attributes, player, line } = setup(true);
  layer.setState(streaming);
  player.className = 'ytp-fullscreen';
  expect(attributes.has(activeAttribute)).toBe(true);
  layer.setPreferences({ ...DEFAULT_PREFERENCES, mode: 'native' });
  layer.setState({ ...streaming, completed: 80 });
  expect(attributes.has(activeAttribute)).toBe(false);
  expect(line.hidden).toBe(true);
  layer.setPreferences(DEFAULT_PREFERENCES);
  layer.setState({ status: 'READY', mode: 'bilingual', fromCache: false });
  expect(attributes.has(activeAttribute)).toBe(true);
  const toggleAttribute = vi.fn();
  layer.attach({ ...player, toggleAttribute } as HTMLElement);
  expect(attributes.has(activeAttribute)).toBe(false);
  expect(toggleAttribute).toHaveBeenCalledWith(activeAttribute, true);
  layer.setCues([]);
  layer.setState(streaming);
  expect(toggleAttribute).toHaveBeenLastCalledWith(activeAttribute, false);
});

it('采集标记独立于显示模式，样式仅隐藏字幕绘制，保留 CC 按钮及字幕节点', () => {
  const { layer, attributes } = setup(true);
  attributes.add(capturingAttribute);
  layer.setState({ status: 'EXTRACTING' });
  expect([...attributes]).toEqual(['data-yt-ai-subtitles-capturing']);
  const sheet = document.adoptedStyleSheets[0] as CSSStyleSheet & { css: string };
  for (const rule of ['[data-yt-ai-subtitles-active]', '[data-yt-ai-subtitles-capturing]',
    '.ytp-caption-window-container *', '.caption-window *', '.ytp-caption-segment',
    'opacity: 0 !important', 'visibility: hidden !important', 'pointer-events: none !important']) {
    expect(sheet.css).toContain(rule);
  }
  expect(sheet.css).not.toMatch(/display:|ytp-subtitles-button/);
});

it('捕获指针，上拖只在松手时保存，取消回退，复原按钮归零', () => {
  const { node, save, reset } = setup(true);
  const fire = (type: string, clientY: number) => node.dispatchEvent(Object.assign(
    new Event(type), { button: 0, pointerId: 7, clientY }));
  fire('pointerdown', 600);
  expect(node.setPointerCapture).toHaveBeenCalledWith(7);
  fire('pointermove', 420);
  expect(node.style.setProperty).toHaveBeenCalledWith('--bottom-hidden', '216px');
  expect(save).not.toHaveBeenCalled();
  fire('pointerup', 420);
  expect(save).toHaveBeenCalledWith(0.25);
  fire('pointerdown', 420);
  fire('pointermove', -400);
  expect(node.style.setProperty).toHaveBeenCalledWith('--bottom-visible', '614px');
  fire('pointercancel', -400);
  expect(node.style.setProperty).toHaveBeenLastCalledWith('--bottom-hidden', '216px');
  expect(save).toHaveBeenCalledTimes(1);
  reset.dispatchEvent(new Event('click'));
  expect(save).toHaveBeenLastCalledWith(0);
  expect(node.style.setProperty).toHaveBeenLastCalledWith('--bottom-hidden', '36px');
});

it('字幕与复原按钮均阻止指针、鼠标、单击和双击事件传到播放器', () => {
  const { node, reset } = setup(true);
  const playerClick = vi.fn();
  for (const target of [node, reset]) {
    for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'dblclick']) {
      target.addEventListener(type, event => { if (!event.cancelBubble) playerClick(); });
      target.dispatchEvent(new Event(type, { bubbles: true }));
    }
  }
  expect(playerClick).not.toHaveBeenCalled();
});

it('极小播放器中多行字幕放不下时保留顶部复原空间', () => {
  const { layer, node } = setup(true);
  node.offsetHeight = 1408;
  layer.setPreferences({ ...DEFAULT_PREFERENCES, bottomOffsetRatio: 0.78 });
  expect(node.style.setProperty).toHaveBeenCalledWith('--fit', '0.5');
  expect(node.style.setProperty).toHaveBeenCalledWith('--bottom-visible', '0px');
  expect(node.style.setProperty).toHaveBeenCalledWith('--bottom-hidden', '0px');
});

it.each([true, false])('跨句空档保留字幕和拖拽，空档松手为 %s', inGap => {
  const { node, layer, frame, line, save } = setup(true);
  layer.setCues([0, 3].map(i => ({ startMs: i * 1000, endMs: i * 1000 + 2000,
    startId: i, endId: i, en: String(i), zh: '' })));
  const fire = (type: string, clientY: number) => node.dispatchEvent(Object.assign(
    new Event(type), { button: 0, pointerId: 8, clientY }));
  fire('pointerdown', 600);
  frame()(0, { mediaTime: 2.4 });
  expect(line.hidden).toBe(false);
  expect(line.textContent).toBe('0');
  fire('pointermove', 420);
  expect(save).not.toHaveBeenCalled();
  if (!inGap) frame()(0, { mediaTime: 3.1 });
  fire('pointerup', 420);
  expect(save).toHaveBeenCalledExactlyOnceWith(0.25);
  expect(line.hidden).toBe(inGap);
  frame()(0, { mediaTime: 3.2 });
  expect(line.hidden).toBe(false);
  expect(line.textContent).toBe('3');
});

it('悬停锁定控制条切换中的实际底距，拖动不跳位，离开解除', () => {
  const { node } = setup(true);
  vi.stubGlobal('getComputedStyle', () => ({ bottom: '43px', getPropertyValue: () => '36px' }));
  node.dispatchEvent(new Event('pointerenter'));
  expect(node.style.setProperty).toHaveBeenCalledWith('--bottom-anchored', '43px');
  node.dispatchEvent(Object.assign(new Event('pointerdown'), { button: 0, pointerId: 2, clientY: 600 }));
  node.dispatchEvent(new Event('pointerleave'));
  expect(node.classList.remove).not.toHaveBeenCalledWith('anchored');
  node.dispatchEvent(Object.assign(new Event('pointermove'), { pointerId: 2, clientY: 420 }));
  expect(node.style.setProperty).toHaveBeenCalledWith('--bottom-anchored', '223px');
  node.dispatchEvent(Object.assign(new Event('pointerup'), { pointerId: 2 }));
  expect(node.classList.remove).toHaveBeenCalledWith('anchored');
});
