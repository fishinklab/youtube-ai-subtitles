import type { Json3Document } from '../shared/types';

// srv3 的 p/s 使用毫秒，旧 transcript/text 使用秒。仅提取文字，不把 XML 插入页面。
export function decodeTimedText(body: string): unknown {
  if (!body.trimStart().startsWith('<')) return JSON.parse(body);
  if (/<!DOCTYPE/i.test(body)) return;
  const xml = new DOMParser().parseFromString(body, 'application/xml');
  if (xml.querySelector('parsererror')) return;
  const events: Json3Document['events'] = [];
  for (const p of xml.querySelectorAll('timedtext > body > p, transcript > text')) {
    const legacy = p.localName === 'text';
    const start = p.getAttribute(legacy ? 'start' : 't');
    if (!start) continue;
    const scale = legacy ? 1000 : 1;
    const tStartMs = Math.round(Number(start) * scale);
    const dDurationMs = Math.round(Number(p.getAttribute(legacy ? 'dur' : 'd')) * scale);
    const segs = Array.from(p.childNodes, node => ({
      utf8: node.nodeName === 'br' ? ' ' : node.textContent ?? '',
      tOffsetMs: node instanceof Element && node.hasAttribute('t') ? Number(node.getAttribute('t')) : undefined,
    }));
    events.push({ tStartMs, dDurationMs, segs });
  }
  if (events.length) return { events };
}

// 播放器自动翻译时，tlang 对应的分词和时间已经属于目标语言。
// 去掉它即可请求原轨。不要用 URLSearchParams 重写其余签名和播放参数。
export function originalCaptionUrl(url: URL): URL | undefined {
  if (url.pathname !== '/api/timedtext' || !url.searchParams.has('tlang')) return;
  const original = new URL(url.href);
  original.search = url.search.slice(1).split('&')
    .filter(pair => !new URLSearchParams(pair).has('tlang')).join('&');
  return original;
}
