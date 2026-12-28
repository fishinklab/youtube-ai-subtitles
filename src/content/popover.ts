import { BACKGROUND_PRESETS, SUBTITLE_MODE_LABELS } from './subtitle-lookup';
import type { SubtitlePreferences } from './subtitle-lookup';
import type { PanelState, SubtitleMode } from '../shared/types';

const styles = `
  :host { all: initial; position: absolute; top: clamp(12px, calc(100% - 360px), 74px); right: min(26px, 5%);
    bottom: 12px; pointer-events: none; z-index: 1001;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #f1f5f9; }
  [hidden] { display: none !important; }
  button { cursor: pointer; font: inherit; color: inherit; }
  button:disabled { opacity: .45; cursor: default; }
  button:focus-visible, input:focus-visible { outline: 2px solid #5eead4; outline-offset: 2px; }
  .menu { box-sizing: border-box; width: 268px; max-width: calc(100vw - 30px); max-height: 100%; pointer-events: auto;
    overflow: auto; overscroll-behavior: contain; padding: 14px; border-radius: 14px;
    background: rgba(17,21,30,.92); backdrop-filter: blur(20px); border: 1px solid rgba(255,255,255,.13);
    box-shadow: 0 18px 44px rgba(0,0,0,.65); font-size: 12px; }
  .header, .row { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
  .header { margin-bottom: 12px; font-weight: 600; }
  .badge { font: 10px ui-monospace, monospace; color: #5eead4; background: rgba(94,234,212,.14);
    border: 1px solid rgba(94,234,212,.32); padding: 2px 6px; border-radius: 99px; }
  .modes { display: grid; grid-template-columns: repeat(4,1fr); gap: 4px; padding: 3px; border-radius: 9px;
    background: rgba(255,255,255,.05); margin-bottom: 12px; }
  .mode { padding: 6px 0; border-radius: 6px; border: 0; background: transparent;
    color: #cbd5e1; font-size: 11px; }
  .mode[aria-pressed="true"] { color: white; font-weight: 600; background: rgba(255,255,255,.14); }
  .presets { grid-template-columns: repeat(3,1fr); margin: 0; }
  output { width: 34px; text-align: right; font-variant-numeric: tabular-nums; }
  .row { padding: 7px 2px; color: #cbd5e1; }
  .order, .actions button { color: #f1f5f9; border: 1px solid rgba(255,255,255,.08); font-size: 11px; }
  .order { padding: 3px 8px; border-radius: 6px; background: rgba(255,255,255,.08); }
  input { appearance: none; width: 112px; max-width: 50%; height: 16px; margin: 0;
    cursor: pointer; background: transparent; }
  input::-webkit-slider-runnable-track { height: 4px; border-radius: 99px;
    background: linear-gradient(to right,#5eead4 var(--fill),rgba(255,255,255,.14) var(--fill)); }
  input::-webkit-slider-thumb { appearance: none; width: 11px; height: 11px; margin-top: -3.5px;
    border-radius: 50%; background: white; box-shadow: 0 1px 4px rgba(0,0,0,.5); }
  .result-notice { color: #cbd5e1; line-height: 1.5; margin: 4px 2px 0; overflow-wrap: anywhere; white-space: pre-line; }
  .actions { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-top: 10px;
    padding-top: 10px; border-top: 1px solid rgba(255,255,255,.08); }
  .actions button { border-radius: 8px; padding: 7px 6px; background: rgba(255,255,255,.06); }
  button:hover:not(:disabled) { background-color: rgba(255,255,255,.14); }
`;

interface MenuActions {
  update: (patch: Partial<SubtitlePreferences>) => void;
  exportSrt: () => void;
  retranslate: () => void;
}

export class Popover {
  readonly host = document.createElement('div');
  private readonly shadow = this.host.attachShadow({ mode: 'open' });
  private readonly menu: HTMLElement;
  private readonly badge: HTMLElement;
  private readonly resultNotice: HTMLElement;
  private readonly modes: HTMLButtonElement[];
  private readonly order: HTMLButtonElement;
  private readonly font: HTMLInputElement;
  private readonly opacity: HTMLInputElement;
  private readonly exportButton: HTMLButtonElement;
  private chineseFirst = true;

  constructor({ update, exportSrt, retranslate }: MenuActions) {
    const modeButtons = Object.entries(SUBTITLE_MODE_LABELS)
      .map(([mode, label]) => `<button type="button" class="mode" data-mode="${mode}">${label}</button>`).join('');
    this.shadow.innerHTML = `<style>${styles}</style>
      <section class="menu" role="dialog" aria-labelledby="menu-title" hidden>
        <header class="header"><span id="menu-title">AI 精翻字幕</span><span class="badge"></span></header>
        <div class="modes" role="group" aria-label="字幕模式">${modeButtons}</div>
        <div class="row"><span>双语顺序</span><button type="button" class="order"></button></div>
        <label class="row">字幕字号<input class="font" type="range" min="75" max="150" step="5"><output></output></label>
        <label class="row">背景透明度<input class="opacity" type="range" min="0" max="95" step="1"><output></output></label>
        <div class="modes presets" role="group" aria-label="背景预设">
          ${BACKGROUND_PRESETS.map(({ label, opacity }) =>
            `<button type="button" class="mode" data-opacity="${opacity}">${label}</button>`).join('')}
        </div>
        <p class="result-notice" hidden></p>
        <div class="actions">
          <button type="button" class="export">↓ 导出 .srt</button>
          <button type="button" class="rerun">↻ 重新精翻</button>
        </div>
      </section>`;
    this.menu = this.shadow.querySelector('.menu')!;
    this.badge = this.shadow.querySelector('.badge')!;
    this.resultNotice = this.shadow.querySelector('.result-notice')!;
    this.modes = Array.from(this.shadow.querySelectorAll('[data-mode]'));
    this.order = this.shadow.querySelector('.order')!;
    this.font = this.shadow.querySelector('.font')!;
    this.opacity = this.shadow.querySelector('.opacity')!;
    this.exportButton = this.shadow.querySelector('.export')!;
    for (const button of this.modes) {
      button.addEventListener('click', () => update({ mode: button.dataset.mode as SubtitleMode }));
    }
    for (const button of this.shadow.querySelectorAll<HTMLButtonElement>('[data-opacity]')) {
      button.addEventListener('click', () => update({ backgroundOpacity: Number(button.dataset.opacity) }));
    }
    this.order.addEventListener('click', () => update({ chineseFirst: !this.chineseFirst }));
    this.font.addEventListener('input', () => update({ fontScale: this.font.valueAsNumber / 100 }));
    this.opacity.addEventListener('input', () => update({ backgroundOpacity: this.opacity.valueAsNumber / 100 }));
    this.exportButton.addEventListener('click', exportSrt);
    this.shadow.querySelector('.rerun')!.addEventListener('click', retranslate);
    for (const type of ['pointerdown', 'mousedown', 'click', 'dblclick', 'keydown', 'keyup', 'wheel']) {
      this.shadow.addEventListener(type, (event) => event.stopPropagation());
    }
  }

  attach(player: HTMLElement | null): void {
    if (player && this.host.parentElement !== player) player.append(this.host);
    if (!player) this.host.remove();
  }

  get open(): boolean { return !this.menu.hidden; }

  setOpen(open: boolean): void {
    if (this.open === open) return;
    this.menu.hidden = !open;
    if (open) this.modes.find((button) => button.getAttribute('aria-pressed') === 'true')?.focus();
  }

  setPreferences({ mode, chineseFirst, fontScale, backgroundOpacity }: SubtitlePreferences): void {
    this.chineseFirst = chineseFirst;
    for (const button of this.modes) button.setAttribute('aria-pressed', String(button.dataset.mode === mode));
    this.order.textContent = chineseFirst ? '上中 / 下英 ⇅' : '上英 / 下中 ⇅';
    this.order.setAttribute('aria-label', `双语顺序，${this.order.textContent}`);
    for (const button of this.shadow.querySelectorAll<HTMLButtonElement>('[data-opacity]')) {
      button.setAttribute('aria-pressed', String(Number(button.dataset.opacity) === backgroundOpacity));
    }
    const sliders: Array<[HTMLInputElement, number, string]> = [
      [this.font, Math.round(fontScale * 100), `${Math.round(fontScale * 100)}%`],
      [this.opacity, Math.round(backgroundOpacity * 100), `${Math.round(backgroundOpacity * 100)}%`],
    ];
    for (const [input, value, label] of sliders) {
      input.valueAsNumber = value;
      input.nextElementSibling!.textContent = label;
      input.setAttribute('aria-valuetext', label);
      input.style.setProperty('--fill', `${(value - Number(input.min)) / (Number(input.max) - Number(input.min)) * 100}%`);
    }
    this.exportButton.disabled = mode === 'native';
    this.exportButton.title = mode === 'native' ? '选择双语、纯中文或仅英文后导出' : '';
  }

  setResult(state: Extract<PanelState, { status: 'READY' | 'TRANSLATING' }>): void {
    const streaming = state.status === 'TRANSLATING';
    this.shadow.querySelector<HTMLButtonElement>('.rerun')!.disabled = streaming;
    if (streaming) {
      this.badge.textContent = '精翻中';
      this.resultNotice.textContent = '仅导出当前已收到的字幕';
      this.resultNotice.hidden = false;
      return;
    }
    const { fromCache, fallbackChunks = 0, congestedChunks = 0, cacheWarning, transcript, notice } = state;
    this.badge.textContent = (fromCache ? '已缓存 · 0 耗额' : '本次精翻') + (transcript ? ' · 文稿分段' : '');
    const otherFallbacks = fallbackChunks - congestedChunks;
    this.resultNotice.textContent = [
      notice,
      congestedChunks > 0 && `其中 ${congestedChunks} 段因 Gemini 请求失败保留原文，可点重新精翻补齐`,
      otherFallbacks > 0 && `${otherFallbacks} 段包含原文，可点重新精翻补齐`,
      cacheWarning,
    ].filter(Boolean).join('\n');
    this.resultNotice.hidden = !this.resultNotice.textContent;
  }
}
