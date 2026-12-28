import { normalizeBottomOffset } from '../shared/settings';
import type { PanelState, TranslatedCue } from '../shared/types';
import { DEFAULT_PREFERENCES, computeResponsiveSubtitleMetrics, findSubtitle, subtitleLines } from './subtitle-lookup';
import type { SubtitlePreferences } from './subtitle-lookup';

const activeAttribute = 'data-yt-ai-subtitles-active';
export const capturingAttribute = 'data-yt-ai-subtitles-capturing';

const styles = `
  :host { all: initial; position: absolute; inset: 0; container-type: inline-size; z-index: 1000; pointer-events: none;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  [hidden] { display: none !important; }
  .caption { position: absolute; left: 50%; bottom: var(--bottom-visible); transform: translateX(-50%) scale(var(--fit, 1)); transform-origin: bottom center;
    width: max-content; max-width: min(90%, calc(100% - 44px)); pointer-events: auto; user-select: none; touch-action: none; box-sizing: border-box; overflow-wrap: anywhere;
    padding: 4px 12px; border-radius: 8px; background: rgba(10, 12, 16, var(--opacity));
    text-align: center; transition: bottom .16s ease .45s, background-color .14s ease, outline-color .14s ease;
    outline: 1px solid transparent; outline-offset: -1px;
    text-shadow: 0 0 2px #000, 0 1px 4px rgba(0,0,0,.9); }
  .caption.frameless { padding: 2px 6px; background: transparent;
    text-shadow: 0 0 2px #000, 1px 1px 1.5px rgba(0,0,0,.92), -1px -1px 1.5px rgba(0,0,0,.88),
      1px -1px 1.5px rgba(0,0,0,.88), -1px 1px 1.5px rgba(0,0,0,.88),
      0 2px 8px rgba(0,0,0,.85), 0 0 14px rgba(0,0,0,.55); }
  :host-context(.ytp-autohide) .caption { bottom: var(--bottom-hidden); }
  .caption:is(:hover, .dragging, :focus-within) {
    outline-color: rgba(255,255,255,.24); border-radius: 10px; cursor: grab; }
  .caption.frameless:is(:hover, .dragging, :focus-within) {
    background: rgba(14,18,26,.42); backdrop-filter: blur(5px); }
  .caption.anchored { bottom: var(--bottom-anchored) !important; transition-delay: 0s; }
  .caption.dragging { transition: none; cursor: grabbing; }
  .reset-pos { position: absolute; top: -14px; right: -17px; width: 22px; height: 22px;
    display: grid; place-items: center; padding: 0; border-radius: 50%; cursor: pointer;
    background: rgba(14,18,26,.8); backdrop-filter: blur(6px);
    color: #a1a1aa; border: 1px solid #ffffff40; opacity: 0; pointer-events: none;
    transition: opacity .14s ease; text-shadow: none; }
  .reset-pos::before { content: ""; position: absolute; inset: -5px; }
  .caption:is(:hover, .dragging, :focus-within) .reset-pos { opacity: 1; pointer-events: auto; }
  .caption.moved .reset-pos { color: #5eead4; border-color: currentColor; }
  .zh { font-size: var(--size); font-weight: 600; line-height: 1.42; color: white; letter-spacing: .01em; }
  .en { font-size: var(--english-size); font-weight: 500; line-height: 1.38; color: #f1f5f9; }
  .caption div:not([hidden]) + div:not([hidden]) { margin-top: 4px; }
  .progress { position: absolute; top: 14px; right: 16px; display: flex; align-items: center;
    gap: 10px; max-width: calc(100% - 32px); box-sizing: border-box; padding: 7px 13px;
    border-radius: 999px; background: rgba(14,18,26,.78); backdrop-filter: blur(14px);
    border: 1px solid rgba(94,234,212,.32); font-size: 12px; color: #e2f9f5;
    box-shadow: 0 8px 24px rgba(0,0,0,.4); opacity: 0; visibility: hidden;
    transition: opacity .24s ease, visibility 0s linear .24s; }
  .progress.visible { opacity: 1; visibility: visible; transition-delay: 0s; }
  .progress.completed { transition-delay: .55s, .79s; }
  .progress.error { border-color: #fda4af; border-radius: 10px; font-size: 14px;
    color: #fff; background: rgba(58,15,26,.96); max-width: min(460px, 92%); line-height: 1.5;
    align-items: flex-start; }
  .progress-text { min-width: 0; white-space: pre-line; overflow-wrap: anywhere; }
  .error .dot { margin-top: 6px; }
  .error .dot { background: #fda4af; box-shadow: none; }
  .error .bar { display: none; }
  .dot { width: 8px; height: 8px; flex: none; border-radius: 50%; background: #5eead4;
    box-shadow: 0 0 8px #5eead4; }
  .bar { width: 56px; height: 4px; border-radius: 99px; overflow: hidden;
    background: rgba(255,255,255,.14); }
  .fill { display: block; width: 0; height: 100%; border-radius: inherit; background: linear-gradient(90deg,#5eead4,#60a5fa);
    transition: width .16s ease; }
  @media (prefers-reduced-motion: reduce) { .caption, .progress, .fill { transition: none; } }
`;

export class SubtitleLayer {
  private readonly host = document.createElement('div');
  private readonly shadow = this.host.attachShadow({ mode: 'open' });
  private readonly caption: HTMLElement;
  private readonly lines: HTMLElement[];
  private readonly progress: HTMLElement;
  private readonly progressText: HTMLElement;
  private readonly fill: HTMLElement;
  private player: HTMLElement | null = null;
  private video: HTMLVideoElement | null = null;
  private cancelFrame?: () => void;
  private mediaMs?: number;
  private readonly events = ['play', 'playing', 'pause', 'seeking', 'seeked', 'ratechange', 'ended', 'emptied', 'loadedmetadata'];
  private cues: readonly TranslatedCue[] = [];
  private preferences = DEFAULT_PREFERENCES;
  private cue: TranslatedCue | null = null;
  private active = false;

  private hoverLift?: number;
  private drag?: { id: number; y: number; start: number; ratio: number; height: number };

  constructor(private readonly savePosition?: (ratio: number) => void) {
    this.shadow.innerHTML = `<style>${styles}</style>
      <div class="caption" hidden><div hidden></div><div hidden></div>
        <button type="button" class="reset-pos" title="恢复默认位置" aria-label="恢复默认位置">
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor"
            stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
            <path d="M2 2v5h5 M2 7a6 6 0 1 1 1.5 5"/>
          </svg>
        </button>
      </div>
      <div class="progress" role="status"><span class="dot" aria-hidden="true"></span>
        <span class="progress-text"></span>
        <span class="bar" aria-hidden="true"><span class="fill"></span></span>
      </div>`;
    this.caption = this.shadow.querySelector('.caption')!;
    this.lines = Array.from(this.caption.querySelectorAll('div'));
    this.progress = this.shadow.querySelector('.progress')!;
    this.progressText = this.shadow.querySelector('.progress-text')!;
    this.fill = this.shadow.querySelector('.fill')!;

    this.bindPositionControls(this.shadow.querySelector('.reset-pos')!);

    const sheet = new CSSStyleSheet();
    sheet.replaceSync(`
      #movie_player:is([${activeAttribute}], [${capturingAttribute}])
        :is(.ytp-caption-window-container, .caption-window, .ytp-caption-segment, .ytp-caption-window-container *, .caption-window *) {
        opacity: 0 !important;
        visibility: hidden !important;
        pointer-events: none !important;
      }
    `);
    document.adoptedStyleSheets.push(sheet);
    this.setPreferences(this.preferences);
  }

  private bindPositionControls(reset: HTMLButtonElement): void {
    const caption = this.caption;
    for (const element of [caption, reset]) {
      for (const name of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'dblclick']) {
        element.addEventListener(name, event => event.stopPropagation());
      }
    }
    // 控制条刚弹出时给鼠标留出抵达时间。进入后锁定当时的避让量，
    // 拖动仍按相对高度保存，离开后再跟随播放器显隐。
    caption.addEventListener('pointerenter', () => {
      if (this.drag) return;
      const style = getComputedStyle(caption);
      this.hoverLift = parseFloat(style.bottom) - parseFloat(style.getPropertyValue('--bottom-hidden'));
      this.updateMetrics();
      caption.classList.add('anchored');
    });
    const releaseAnchor = () => {
      this.hoverLift = undefined;
      caption.classList.remove('anchored');
    };
    caption.addEventListener('pointerleave', () => {
      if (!this.drag) releaseAnchor();
    });
    reset.addEventListener('mousedown', event => event.preventDefault());
    reset.addEventListener('click', () => this.commitPosition(0));
    caption.addEventListener('pointerdown', event => {
      if (event.button !== 0 || this.drag || !this.player) return;
      const { clientWidth, clientHeight } = this.player;
      const { effectiveHeight } = computeResponsiveSubtitleMetrics(clientWidth, clientHeight, this.preferences.fontScale);
      if (!effectiveHeight) return;
      // 禁止浏览器接管为原生拖放，否则移动几像素后会收到 pointercancel。
      event.preventDefault();
      caption.setPointerCapture(event.pointerId);
      const start = this.preferences.bottomOffsetRatio;
      this.drag = { id: event.pointerId, y: event.clientY, start, ratio: start, height: effectiveHeight };
      caption.classList.add('dragging');
    });
    caption.addEventListener('dragstart', event => event.preventDefault());
    caption.addEventListener('pointermove', event => {
      const drag = this.drag;
      if (!drag || drag.id !== event.pointerId) return;
      drag.ratio = normalizeBottomOffset(drag.start + (drag.y - event.clientY) / drag.height);
      this.updateMetrics();
    });
    const finish = (event: PointerEvent) => {
      const drag = this.drag;
      if (!drag || drag.id !== event.pointerId) return;
      this.drag = undefined;
      caption.classList.remove('dragging');
      if (event.type === 'pointerup' && drag.ratio !== drag.start) this.commitPosition(drag.ratio);
      else this.updateMetrics();
      if (this.hoverLift !== undefined && !caption.matches(':hover')) releaseAnchor();
      // 空档内 sync 已将 cue 置空，即使下一帧仍为空也要立即收起。
      this.render();
    };
    caption.addEventListener('pointerup', finish);
    caption.addEventListener('pointercancel', finish);
    caption.addEventListener('lostpointercapture', finish);
  }

  private commitPosition(bottomOffsetRatio: number): void {
    this.preferences = { ...this.preferences, bottomOffsetRatio };
    this.updateMetrics();
    this.savePosition?.(bottomOffsetRatio);
  }

  attach(player: HTMLElement | null): void {
    const playerChanged = this.player !== player;
    if (playerChanged) {
      this.player?.removeAttribute(activeAttribute);
      this.resizeObserver.disconnect();
      this.player = player;
      if (player) {
        this.resizeObserver.observe(player);
        this.resizeObserver.observe(this.caption);
        this.updateMetrics();
      }
    }
    if (player && this.host.parentElement !== player) player.append(this.host);
    if (!player) this.host.remove();

    const video = player?.querySelector<HTMLVideoElement>('video.html5-main-video')
      ?? player?.querySelector<HTMLVideoElement>('video') ?? null;
    if (video === this.video) {
      if (playerChanged) this.render();
      return;
    }
    this.cancelFrame?.();
    for (const event of this.events) this.video?.removeEventListener(event, this.restart);
    this.video = video;
    for (const event of this.events) video?.addEventListener(event, this.restart);
    this.restart();
    if (playerChanged) this.render();
  }

  get durationMs(): number {
    const seconds = this.video?.duration ?? 0;
    return Number.isFinite(seconds) ? seconds * 1000 : 0;
  }

  get timeMs(): number {
    return (this.video?.currentTime ?? 0) * 1000;
  }

  setCues(cues: readonly TranslatedCue[]): void {
    this.cues = cues;
    this.sync();
  }

  setPreferences(preferences: SubtitlePreferences): void {
    this.preferences = preferences;
    this.caption.classList.toggle('frameless', preferences.backgroundOpacity === 0);
    this.caption.style.setProperty('--opacity', String(preferences.backgroundOpacity));
    this.updateMetrics();
    this.render();
  }

  private readonly resizeObserver = new ResizeObserver(() => this.updateMetrics());

  private updateMetrics(): void {
    if (!this.player) return;
    const { clientWidth, clientHeight } = this.player;
    const ratio = this.drag?.ratio ?? this.preferences.bottomOffsetRatio;
    this.caption.classList.toggle('moved', Math.abs(ratio) >= 0.002);
    const metrics = computeResponsiveSubtitleMetrics(clientWidth, clientHeight, this.preferences.fontScale, ratio);
    const { style } = this.caption;
    style.setProperty('--size', metrics.zhPx + 'px');
    style.setProperty('--english-size', metrics.enPx + 'px');
    // 换行、字号或播放器大小变化时，给复原按钮留出顶部空间。
    const available = Math.max(0, clientHeight - 16);
    const captionHeight = this.caption.offsetHeight;
    // 极小窗口中，单靠限制底距也放不下整段多行字幕。
    style.setProperty('--fit', String(captionHeight > available ? available / captionHeight : 1));
    const maxBottom = Math.max(0, available - captionHeight);
    if (this.hoverLift !== undefined) {
      const anchored = Math.max(0, Math.min(maxBottom, metrics.bottomHidden + this.hoverLift));
      style.setProperty('--bottom-anchored', anchored + 'px');
    }
    style.setProperty('--bottom-visible', Math.min(maxBottom, metrics.bottomVisible) + 'px');
    style.setProperty('--bottom-hidden', Math.min(maxBottom, metrics.bottomHidden) + 'px');
  }

  setState(state: PanelState): void {
    const wasActive = this.active;
    this.active = (state.status === 'TRANSLATING' || state.status === 'READY') && this.cues.length > 0;
    const running = state.status === 'TRANSLATING';
    const error = state.status === 'ERROR';
    this.progress.classList.toggle('error', error);
    this.progress.setAttribute('role', error ? 'alert' : 'status');
    if (error) this.progressText.textContent = state.message;
    if (running) {
      const text = state.notice ?? `后台精翻中 ${state.progressPercent ?? 0}% · 退出本页不中断`;
      if (this.progressText.textContent !== text) this.progressText.textContent = text;
      this.fill.style.width = `${state.progressPercent ?? 0}%`;
    }
    if (this.progress.classList.contains('visible') && state.status === 'READY') {
      this.progress.classList.add('completed');
    } else if (state.status !== 'READY') {
      this.progress.classList.remove('completed');
    }
    this.progress.classList.toggle('visible', running || error);
    if (wasActive !== this.active) this.restart();
    else this.sync();
    this.render();
  }

  private readonly restart = () => {
    this.cancelFrame?.();
    this.cancelFrame = undefined;
    this.mediaMs = undefined;
    this.schedule();
    this.sync();
  };

  private schedule(): void {
    const video = this.video;
    if (!video || video.paused || video.seeking || video.ended || !this.active) return;
    const tick = (ms?: number) => {
      if (this.cancelFrame !== cancel || video !== this.video) return;
      this.cancelFrame = undefined;
      this.mediaMs = video.paused || video.seeking ? undefined : ms;
      try { this.sync(); } finally { this.schedule(); }
    };
    let cancel: () => void;
    if (typeof video.requestVideoFrameCallback === 'function') {
      const id = video.requestVideoFrameCallback((_, meta) => tick(meta.mediaTime * 1000));
      cancel = () => video.cancelVideoFrameCallback(id);
    } else {
      const id = requestAnimationFrame(() => tick());
      cancel = () => cancelAnimationFrame(id);
    }
    this.cancelFrame = cancel;
  }

  private readonly sync = () => {
    const cue = this.video && this.active ? findSubtitle(this.cues, this.mediaMs ?? this.timeMs) : null;
    if (this.cue === cue) return;
    this.cue = cue;
    this.render();
  };

  private render(): void {
    const enabled = this.active && this.preferences.mode !== 'native';
    this.player?.toggleAttribute(activeAttribute, enabled);
    const lines = enabled ? subtitleLines(this.cue, this.preferences) : [];
    if (enabled && this.drag && !lines.length) return;
    this.lines.forEach((node, index) => {
      const line = lines[index];
      const hidden = !line;
      if (node.hidden !== hidden) node.hidden = hidden;
      if (!line) return;
      if (node.className !== line.language) node.className = line.language;
      if (node.textContent !== line.text) node.textContent = line.text;
    });
    const hidden = lines.length === 0;
    if (this.caption.hidden !== hidden) this.caption.hidden = hidden;
  }
}
