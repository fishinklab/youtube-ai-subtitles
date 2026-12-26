import type { TranslatedCue } from './types';

export type RawCue = { i: number; z: string } | Pick<TranslatedCue, 'startId' | 'endId' | 'en' | 'zh'>;

// 只在对象闭合时交付。保留完整文档供结束时校验分隔符、外层结构及截断。
export class IncrementalCueJsonParser {
  private text = '';
  private cursor = 0;
  private start = -1;
  private depth = 0;
  private quoted = false;
  private escaped = false;
  private ended = false;
  private count = 0;

  constructor(private readonly onCue: (cue: RawCue) => void) {}

  push(fragment: string) {
    this.text += fragment;
    if (this.ended) return;
    if (!this.cursor) {
      const prefix = /^\s*\{\s*"items"\s*:\s*\[/u.exec(this.text);
      if (!prefix) return;
      this.cursor = prefix[0].length;
    }
    for (; this.cursor < this.text.length; this.cursor++) {
      const c = this.text[this.cursor];
      if (this.quoted) {
        if (this.escaped) this.escaped = false;
        else if (c === '\\') this.escaped = true;
        else if (c === '"') this.quoted = false;
      } else if (c === '"') this.quoted = true;
      else if (c === '{') {
        if (this.depth++ === 0) this.start = this.cursor;
      } else if (c === '}' && --this.depth === 0) {
        const cue = JSON.parse(this.text.slice(this.start, this.cursor + 1));
        this.count++;
        this.onCue(cue);
      } else if (c === ']' && !this.depth) {
        this.ended = true;
        return;
      }
    }
  }

  finish(): RawCue[] {
    const result = JSON.parse(this.text);
    if (!this.ended || !Array.isArray(result.items) || result.items.length !== this.count
      || Object.keys(result).length !== 1) throw new SyntaxError('字幕结构不完整');
    return result.items;
  }
}

export async function* readSse(body: ReadableStream<Uint8Array>, onBytes: () => void, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const reader = body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener('abort', cancel, { once: true });
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffer = '';
  let lines: string[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (value?.length) onBytes();
      buffer += decoder.decode(value, { stream: !done });
      if (done) buffer += '\n\n';
      let end: number;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end).replace(/\r$/u, '');
        buffer = buffer.slice(end + 1);
        if (line.startsWith('data:')) lines.push(line.slice(5).replace(/^ /u, ''));
        if (!line && lines.length) {
          const data = lines.join('\n');
          lines = [];
          if (data === '[DONE]') return;
          if (data.trim()) yield JSON.parse(data);
        }
      }
      if (done) return;
    }
  } finally {
    signal?.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}
