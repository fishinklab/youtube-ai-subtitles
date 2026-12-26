import { afterEach, expect, it, vi } from 'vitest';
import { BRIDGE_NAMESPACE } from '../src/shared/types';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

it.each(['xhr', 'fetch'])('%s 观察到自动翻译时按需复用播放参数，只向内容脚本交付英文原轨', async transport => {
  const location = new URL('https://www.youtube.com/watch?v=example');
  const baseUrl = location.origin + '/api/timedtext?v=example&lang=en&kind=asr';
  const source = baseUrl + '&fmt=json3&playback=abc%20def';
  const translated = source + '&tlang=zh-Hans';
  const originalBody = { events: [{ tStartMs: 2080, dDurationMs: 1020,
    segs: [{ utf8: 'JavaScript' }, { utf8: ' a', tOffsetMs: 880 }] }] };
  const fetch = vi.fn(async (url: string) => new Response(url === source ? JSON.stringify(originalBody) : ''));
  const postMessage = vi.fn();
  const page = Object.assign(new EventTarget(), { fetch, postMessage, ytInitialPlayerResponse: {
    videoDetails: { videoId: 'example' },
    captions: { playerCaptionsTracklistRenderer: {
      captionTracks: [{ baseUrl, languageCode: 'en', kind: 'asr' }],
    } },
  } });
  class Xhr extends EventTarget {
    open(_method: string, _url: string) {}
    send() {}
  }
  vi.stubGlobal('location', location);
  vi.stubGlobal('window', page);
  vi.stubGlobal('document', Object.assign(new EventTarget(), { getElementById: () => null }));
  vi.stubGlobal('XMLHttpRequest', Xhr);
  await import('../src/injected/yt-bridge');
  if (transport === 'xhr') {
    const xhr = new Xhr();
    xhr.open('GET', translated);
    xhr.send();
  } else await page.fetch(translated);
  expect(fetch).toHaveBeenCalledTimes(transport === 'xhr' ? 0 : 1);

  const request = Object.assign(new Event('message'), {
    origin: location.origin, source: page, data: {
      namespace: BRIDGE_NAMESPACE, direction: 'request', operation: 'GET_NATIVE_CAPTIONS', requestId: 'request',
    },
  });
  page.dispatchEvent(request);
  await vi.waitFor(() => expect(postMessage).toHaveBeenCalledOnce());
  expect(fetch.mock.lastCall?.[0]).toBe(source);
  const result = postMessage.mock.calls[0][0].result;
  expect(result).toMatchObject({ status: 'OK', json3: originalBody, track: { languageCode: 'en', kind: 'asr' } });
  expect(JSON.stringify(result)).not.toContain('playback=');
});
