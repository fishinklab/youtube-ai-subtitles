import { describe, expect, it, vi } from 'vitest';
import { IncrementalCueJsonParser, readSse } from '../src/shared/stream-parser';

const first = { startId: 0, endId: 1, en: 'a\\b "x" } ]', zh: '中文“引号” { \\ "你好"' };
const second = { startId: 2, endId: 2, en: 'Next', zh: '下一句' };

describe('流式字幕解析', () => {
  it('逐字符扫描，首个对象一闭合就回调，不等待后续对象', () => {
    const emit = vi.fn();
    const parser = new IncrementalCueJsonParser(emit);
    for (const char of '{ "items" : [ ' + JSON.stringify(first)) parser.push(char);
    expect(emit).toHaveBeenCalledExactlyOnceWith(first);
    parser.push(',' + JSON.stringify(second) + ']}');
    expect(emit.mock.calls.flat()).toEqual([first, second]);
    expect(parser.finish()).toEqual([first, second]);
  });

  it('跨字节解码中文、CRLF 与 LF，支持多行 data 和心跳', async () => {
    const text = ': ping\r\n\r\ndata: {\r\ndata: "text":"中文"}\r\n\r\ndata: {"text":"二"}\n\ndata: [DONE]\n\n';
    const body = new ReadableStream<Uint8Array>({ start(controller) {
      for (const byte of new TextEncoder().encode(text)) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    } });
    const events = [];
    for await (const event of readSse(body, vi.fn())) events.push(event);
    expect(events).toEqual([{ text: '中文' }, { text: '二' }]);
  });

  it('截断的对象不回调，已闭合的对象仍然可用', () => {
    const emit = vi.fn();
    const parser = new IncrementalCueJsonParser(emit);
    parser.push('{"items":[' + JSON.stringify(first) + ',{"zh":"未完');
    expect(() => parser.finish()).toThrow();
    expect(emit).toHaveBeenCalledExactlyOnceWith(first);
  });
});

it('紧凑协议逐字符交付并兼容旧项', () => {
  const emit = vi.fn();
  const parser = new IncrementalCueJsonParser(emit);
  const compact = { i: 17, z: '中文 } "引号"' };
  for (const char of '{"items":[' + JSON.stringify(compact)) parser.push(char);
  expect(emit).toHaveBeenCalledWith(compact);
  parser.push(',' + JSON.stringify(second) + ']}');
  expect(parser.finish()).toEqual([compact, second]);
});
