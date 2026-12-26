import type { PanelState, TranslatedCue } from '../shared/types';
import { DEFAULT_PREFERENCES, computeResponsiveSubtitleMetrics, findSubtitle, subtitleLines } from './subtitle-lookup';
import type { SubtitlePreferences } from './subtitle-lookup';

const activeClass = 'yt-ai-subtitles-active';
export const capturingClass = 'yt-ai-subtitles-capturing';

const styles = `
  :host { all: initial; position: absolute; inset: 0; container-type: inline-size; z-index: 56; pointer-events: none;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  [hidden] { display: none !important; }
  .caption { position: absolute; left: 50%; bottom: var(--bottom-visible); transform: translateX(-50%);
    width: max-content; max-width: 90%; box-sizing: border-box; overflow-wrap: anywhere;
    padding: 4px 12px; border-radius: 8px; background: rgba(10, 12, 16, var(--opacity));
    text-align: center; transition: bottom .16s ease;
    text-shadow: 0 0 2px #000, 0 1px 4px rgba(0,0,0,.9); }
  .caption.frameless { padding: 2px 6px; background: transparent;
    text-shadow: 0 0 2px #000, 1px 1px 1.5px rgba(0,0,0,.92), -1px -1px 1.5px rgba(0,0,0,.88),
      1px -1px 1.5px rgba(0,0,0,.88), -1px 1px 1.5px rgba(0,0,0,.88),
      0 2px 8px rgba(0,0,0,.85), 0 0 14px rgba(0,0,0,.55); }
  :host-context(.ytp-autohide) .caption { bottom: var(--bottom-hidden); }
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

  constructor() {
    this.shadow.innerHTML = `<style>${styles}</style>
      <div class="caption" hidden><div hidden></div><div hidden></div></div>
      <div class="progress" role="status"><span class="dot" aria-hidden="true"></span>
        <span class="progress-text"></span>
        <span class="bar" aria-hidden="true"><span class="fill"></span></span>
      </div>`;
    this.caption = this.shadow.querySelector('.caption')!;
    this.lines = Array.from(this.caption.querySelectorAll('div'));
    this.progress = this.shadow.querySelector('.progress')!;
    this.progressText = this.shadow.querySelector('.progress-text')!;
    this.fill = this.shadow.querySelector('.fill')!;

    const sheet = new CSSStyleSheet();
    sheet.replaceSync(`
      #movie_player.${activeClass} .ytp-caption-window-container,
      #movie_player.${capturingClass} .ytp-caption-window-container { visibility: hidden !important; }
    `);
    document.adoptedStyleSheets.push(sheet);
    this.setPreferences(this.preferences);
  }

  attach(player: HTMLElement | null): void {
    const playerChanged = this.player !== player;
    if (playerChanged) {
      this.player?.classList.remove(activeClass);
      this.resizeObserver.disconnect();
      this.player = player;
      if (player) {
        this.resizeObserver.observe(player);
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
    const metrics = computeResponsiveSubtitleMetrics(clientWidth, clientHeight, this.preferences.fontScale);
    const { style } = this.caption;
    style.setProperty('--size', metrics.zhPx + 'px');
    style.setProperty('--english-size', metrics.enPx + 'px');
    style.setProperty('--bottom-visible', metrics.bottomVisible + 'px');
    style.setProperty('--bottom-hidden', metrics.bottomHidden + 'px');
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
    if (this.player?.classList.contains(activeClass) !== enabled) this.player?.classList.toggle(activeClass, enabled);
    const lines = enabled ? subtitleLines(this.cue, this.preferences) : [];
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
