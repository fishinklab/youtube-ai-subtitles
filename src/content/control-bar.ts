import type { PanelState } from '../shared/types';

const styles = `
  :host { all: initial; position: relative; display: inline-flex; flex: none; align-items: center;
    vertical-align: top; height: 100%; margin: 0 6px; }
  [hidden] { display: none !important; }
  button { font: inherit; color: inherit; cursor: pointer; }
  button:focus-visible { outline: 2px solid #5eead4; outline-offset: 2px; }
  .pill, .notice { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  .pill { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap;
    padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; line-height: 16px;
    color: #f1f5f9; background: rgba(255,255,255,.08); border: 1px solid rgba(255,255,255,.16); }
  .pill[data-state="READY"] { color: #5eead4; background: rgba(94,234,212,.16);
    border-color: rgba(94,234,212,.32); box-shadow: 0 0 16px rgba(94,234,212,.18); }
  .pill[aria-busy="true"] { color: #93c5fd; background: rgba(96,165,250,.14);
    border-color: rgba(96,165,250,.36); cursor: progress; }
  .pill[data-state="NO_CAPTIONS"] { color: #94a3b8; background: rgba(255,255,255,.03);
    border-style: dashed; border-color: rgba(255,255,255,.14); }
  .pill[data-state="ERROR"] { color: #fda4af; background: rgba(244,63,94,.13);
    border-color: rgba(244,63,94,.36); }
  .spinner { box-sizing: border-box; width: 9px; height: 9px; border-radius: 50%;
    border: 1.8px solid #93c5fd; border-top-color: transparent; animation: spin .8s linear infinite; }
  .notice { position: absolute; right: 0; bottom: calc(100% + 16px); z-index: 1; display: grid;
    justify-items: start; gap: 8px; width: max-content; max-width: min(380px, 72vw);
    padding: 8px 12px; border: 1px solid rgba(255,255,255,.13); border-radius: 9px;
    color: #f1f5f9; background: rgba(17,21,30,.92); backdrop-filter: blur(12px);
    box-shadow: 0 8px 24px rgba(0,0,0,.4); font-size: 12px; line-height: 1.5; }
  .notice-text { min-width: 0; overflow-wrap: anywhere; white-space: pre-line; }
  .retry { padding: 3px 8px; border-radius: 6px; border: 1px solid rgba(94,234,212,.32);
    background: rgba(94,234,212,.14); color: #5eead4; }
  @keyframes spin { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) { .spinner { animation: none; } }
`;

const noCaptionsMessage = 'YouTube 未提供可用字幕轨，请检查 CC 后重试。';

export class ControlBar {
  readonly host = document.createElement('div');
  private readonly shadow = this.host.attachShadow({ mode: 'open' });
  private readonly button: HTMLButtonElement;
  private readonly label: HTMLElement;
  private readonly spinner: HTMLElement;
  private readonly notice: HTMLElement;
  private readonly noticeText: HTMLElement;
  private readonly retry: HTMLButtonElement;
  private noticeTimer?: number;

  constructor(onClick: () => void, onRetry: () => void) {
    this.shadow.innerHTML = `<style>${styles}</style>
      <button class="pill" type="button"><span class="spinner" hidden></span><span class="label"></span></button>
      <div class="notice" hidden>
        <span class="notice-text" role="status"></span><button class="retry" type="button">重试</button>
      </div>`;
    this.button = this.shadow.querySelector('button')!;
    this.label = this.shadow.querySelector('.label')!;
    this.spinner = this.shadow.querySelector('.spinner')!;
    this.notice = this.shadow.querySelector('.notice')!;
    this.noticeText = this.shadow.querySelector('.notice-text')!;
    this.retry = this.shadow.querySelector('.retry')!;
    this.button.addEventListener('click', onClick);
    this.retry.addEventListener('click', onRetry);
    for (const type of ['pointerdown', 'mousedown', 'click', 'dblclick', 'keyup']) {
      this.shadow.addEventListener(type, (event) => event.stopPropagation());
    }
    this.shadow.addEventListener('keydown', (event) => {
      if (!(event instanceof KeyboardEvent)) return;
      if (event.key === 'Escape' && !this.notice.hidden) {
        this.hideNotice();
        this.focus();
        event.stopPropagation();
      } else if (!(event.altKey && event.code === 'KeyT')) {
        event.stopPropagation();
      }
    });
    this.setState({ status: 'IDLE' });
  }

  attach(player: HTMLElement | null): void {
    const controls = player?.querySelector('.ytp-right-controls');
    if (!controls) {
      this.host.remove();
      return;
    }
    const captions = controls.querySelector('.ytp-subtitles-button');
    let next: Element | null = captions;
    while (next && next.parentElement !== controls) next = next.parentElement;
    if (this.host.parentElement !== controls || (next && this.host.nextElementSibling !== next)) {
      controls.insertBefore(this.host, next);
    }
  }

  setState(state: PanelState): void {
    const { status } = state;
    const running = status === 'EXTRACTING' || status === 'TRANSLATING';
    const interactive = status === 'READY' || (status === 'TRANSLATING' && !!state.translatedCues);
    const labels = {
      IDLE: '✦ AI 精翻',
      EXTRACTING: '精翻 0/…',
      TRANSLATING: status === 'TRANSLATING' ? `精翻 ${state.progressPercent ?? 0}%` : '',
      READY: '✦ AI 精翻 ✓',
      NO_CAPTIONS: '✦ 无原生字幕',
      ERROR: status === 'ERROR' ? `✦ 重试 ${state.message.match(/HTTP \d{3}/u)?.[0] ?? '· 查看原因'}` : '',
    };
    if (this.button.dataset.state !== status) this.hideNotice();
    this.button.dataset.state = status;
    this.label.textContent = labels[status];
    this.spinner.hidden = !running;
    this.button.setAttribute('aria-busy', String(running));
    this.button.setAttribute('aria-disabled', String(running && !interactive));
    this.button.title = status === 'ERROR' ? `${state.message} 点击查看并重试。`
      : status === 'NO_CAPTIONS' ? noCaptionsMessage
      : status === 'EXTRACTING' ? '正在读取原生字幕'
      : status === 'READY' ? 'AI 精翻字幕设置（Alt+T 切换字幕）' : 'AI 精翻（Alt+T）';
    if (interactive) this.button.setAttribute('aria-haspopup', 'dialog');
    else this.button.removeAttribute('aria-haspopup');
  }

  setExpanded(expanded: boolean): void {
    if (this.button.hasAttribute('aria-haspopup')) this.button.setAttribute('aria-expanded', String(expanded));
    else this.button.removeAttribute('aria-expanded');
  }

  showNotice(state: PanelState): void {
    if (state.status !== 'ERROR' && state.status !== 'NO_CAPTIONS') return;
    this.hideNotice();
    this.noticeText.textContent = state.status === 'ERROR' ? state.message : noCaptionsMessage;
    this.retry.hidden = false;
    this.notice.hidden = false;
    if (state.status === 'NO_CAPTIONS') this.noticeTimer = window.setTimeout(() => this.hideNotice(), 3500);
  }

  hideNotice(): void {
    window.clearTimeout(this.noticeTimer);
    this.notice.hidden = true;
  }

  focus(): void { this.button.focus(); }
}
