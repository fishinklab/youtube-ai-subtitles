import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  listGenerateContentModels, pickCongestionFallbackModel, pickFallbackModel, testGeminiConnection, translateGeminiChunk,
} from '../src/background/gemini-client';
import { FLASH_MODEL, NEON_MODEL } from '../src/shared/settings';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const baseUrl = 'https://generativelanguage.googleapis.com/v1beta/models';
const video = { videoId: 'vid', title: 'Gemini', author: 'channel', shortDescription: '' };
const anchors = [{ id: 0, startMs: 12, endMs: 345, text: 'Agent.' }];
const chunk = { index: 0, anchors, contextBefore: [], contextAfter: [], startMs: 12, endMs: 345 };
const settings = { apiKey: 'only-test-header', model: FLASH_MODEL };
const items = [{ startId: 0, endId: 0, en: 'Agent.', zh: 'Agent。' }];
const modelOptions = (...ids: string[]) => ids.map((id) => ({ id, displayName: id }));
const catalog = (...ids: string[]) => Response.json({
  models: ids.map((id) => ({ name: `models/${id}`, displayName: id, supportedGenerationMethods: ['generateContent'] })),
});

function stream(payload: unknown) {
  return new Response(`data: ${JSON.stringify(payload)}\n\n`);
}

describe('Gemini REST 客户端', () => {
  it('使用请求头传 Key 并以结构化 JSON 解析译文', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(stream({
      candidates: [{ content: { parts: [{ thought: true, text: 'ignore' }, { text: JSON.stringify({ items }) }] } }],
    }));
    vi.stubGlobal('fetch', fetchMock);
    const emit = vi.fn();
    await expect(translateGeminiChunk(settings, video, chunk, false, emit)).resolves.toEqual(items);
    expect(emit).toHaveBeenCalledExactlyOnceWith(items[0]);
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe(`${baseUrl}/gemini-3.8-flash:streamGenerateContent?alt=sse`);
    expect(options?.headers).toMatchObject({ 'x-goog-api-key': settings.apiKey });
    const payload = JSON.parse(String(options?.body));
    expect(payload.generationConfig).toMatchObject({
      responseMimeType: 'application/json',
      temperature: 0.2,
      responseSchema: { type: 'OBJECT' },
      thinkingConfig: { thinkingLevel: 'LOW' },
    });
    expect(payload.systemInstruction.parts[0].text).toContain('TARGET_ANCHORS');
    expect(options?.body).not.toContain(settings.apiKey);
  });

  it.each([[429, 'RESOURCE_EXHAUSTED'], [503, 'UNAVAILABLE']])('单次精翻直接透传 HTTP %i', async (status, code) => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({
      error: { status: code },
    }, { status }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(translateGeminiChunk(settings, video, chunk)).rejects.toMatchObject({
      kind: 'transient', status, message: expect.stringContaining(`HTTP ${status}: ${code}`),
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('探活保留 Google 原因，脱敏、压缩换行且不截断', async () => {
    const otherKey = 'AIza' + 'Z'.repeat(35);
    const quotaError = Response.json({ error: {
      status: 'RESOURCE_EXHAUSTED',
      message: `Quota exceeded.\n  limit: 0, key: ${settings.apiKey}, other: ${otherKey}. ${'x'.repeat(300)}`,
    } }, { status: 429 });
    const mock = vi.fn<typeof fetch>().mockResolvedValueOnce(catalog(FLASH_MODEL)).mockResolvedValueOnce(quotaError);
    vi.stubGlobal('fetch', mock);
    const result = testGeminiConnection(settings.apiKey, FLASH_MODEL);
    await expect(result).rejects.toMatchObject({ retryable: false, status: 429 });
    const error = await result.catch((reason: Error) => reason);
    const diagnostic = (error as Error).message;
    expect(diagnostic).toContain('当前项目该模型配额为 0');
    expect(diagnostic).toContain('HTTP 429: RESOURCE_EXHAUSTED');
    const original = diagnostic.split('原始信息: ')[1].slice(0, -2);
    expect(original).toMatch(/^Quota exceeded\. limit: 0, key: 〔已隐藏〕, other: 〔已隐藏〕\./u);
    expect(original.endsWith('x'.repeat(300))).toBe(true);
    expect(diagnostic).not.toContain(settings.apiKey);
    expect(diagnostic).not.toContain(otherKey);
    expect(mock).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['Quota exceeded', { description: 'Quota limit:\n 0' }, '当前项目该模型配额为 0'],
    ['Quota exceeded', { quotaValue: '0', quotaId: 'GenerateRequestsPerDay' }, '当前项目该模型配额为 0'],
    ['Quota exceeded', { quotaId: 'GenerateRequestsPerDayPerProjectPerModel' }, '今日请求配额（RPD）已达上限'],
    ['Quota exceeded: requests per day', {}, '今日请求配额（RPD）已达上限'],
    ['RPD exhausted', {}, '今日请求配额（RPD）已达上限'],
    ['Daily quota exhausted', {}, '今日请求配额（RPD）已达上限'],
  ])('探活识别不可短重试的配额错误 %#', async (message, violation, expected) => {
    const mock = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ error: {
      status: 'RESOURCE_EXHAUSTED', message,
      details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [violation] }],
    } }, { status: 429 }));
    vi.stubGlobal('fetch', mock);
    await expect(testGeminiConnection(settings.apiKey, FLASH_MODEL)).rejects.toMatchObject({
      retryable: false, status: 429, message: expect.stringContaining(expected),
    });
    expect(mock).toHaveBeenCalledOnce();
  });

  it.each([
    ['32s', '2', 'Please retry in 4s.', 32_000],
    ['1.5s', '2', 'Please retry in 4s.', 1500],
    [{ seconds: '2', nanos: 125_000_000 }, '9', 'Please retry in 4s.', 2125],
    [{ nanos: 250_000_000 }, '9', 'Please retry in 4s.', 250],
    ['0s', '9', 'Please retry in 4s.', 0],
    ['invalid', '12', 'Please retry in 4s.', 12_000],
    [undefined, undefined, 'Please retry in 1.25s.', 1250],
    [undefined, 'invalid', 'Please retry in 2s.', 2000],
    [undefined, undefined, 'Quota exceeded for requests per minute.', undefined],
  ])('按 RetryInfo、Retry-After、正文顺序解析临时限流等待 %#', async (retryDelay, retryAfter, message, retryDelayMs) => {
    const response = Response.json({ error: {
      status: 'RESOURCE_EXHAUSTED', message,
      details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay }],
    } }, { status: 429, headers: retryAfter ? { 'Retry-After': retryAfter } : {} });
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValueOnce(response));
    await expect(translateGeminiChunk(settings, video, chunk)).rejects.toMatchObject({
      retryable: true, status: 429, retryDelayMs,
    });
  });

  it.each([FLASH_MODEL, NEON_MODEL])('探活 %s 使用极短回复，遇到限流直接提示，不退避', async model => {
    const mock = vi.fn<typeof fetch>().mockResolvedValueOnce(catalog(model))
      .mockResolvedValueOnce(new Response(null, { status: 429 }));
    vi.stubGlobal('fetch', mock);
    await expect(testGeminiConnection('key', model)).rejects.toThrow('HTTP 429');
    expect(mock).toHaveBeenCalledTimes(2);
    const options = mock.mock.calls[1][1];
    expect(options?.signal).toBe(mock.mock.calls[0][1]?.signal);
    expect(JSON.parse(String(options?.body))).toMatchObject({
      contents: [{ parts: [{ text: 'Reply OK' }] }],
      generationConfig: { maxOutputTokens: 16, thinkingConfig: { thinkingLevel: 'MINIMAL' } },
    });
  });

  it('翻译独立计时，探活两步共享 10 秒截止时间', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const mock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(catalog(FLASH_MODEL))
      .mockResolvedValueOnce(new Response(null))
      .mockResolvedValueOnce(stream({ candidates: [{
        content: { parts: [{ text: JSON.stringify({ items }) }] },
      }] }));
    vi.stubGlobal('fetch', mock);
    await testGeminiConnection(settings.apiKey, FLASH_MODEL);
    await translateGeminiChunk(settings, video, chunk);
    expect(timeout.mock.calls.flat()).toEqual([10_000]);
  });

  it('探活不重复请求断网的接口', async () => {
    const mock = vi.fn<typeof fetch>().mockResolvedValueOnce(catalog(FLASH_MODEL)).mockRejectedValue(new TypeError());
    vi.stubGlobal('fetch', mock);
    await expect(testGeminiConnection('key', FLASH_MODEL)).rejects.toThrow('无法连接');
    expect(mock).toHaveBeenCalledTimes(2);
  });

  it.each([true, false])('思考级别不兼容时只移除一次配置，探活=%s', async probe => {
    const mock = vi.fn<typeof fetch>();
    if (probe) mock.mockResolvedValueOnce(catalog(FLASH_MODEL));
    mock.mockImplementation(async () => Response.json({
      error: { status: 'INVALID_ARGUMENT', message: 'Unsupported thinkingLevel' },
    }, { status: 400 }));
    vi.stubGlobal('fetch', mock);
    await expect(probe ? testGeminiConnection('key', FLASH_MODEL)
      : translateGeminiChunk(settings, video, chunk)).rejects.toThrow('HTTP 400');
    const calls = mock.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(calls.map(([, init]) => JSON.parse(String(init?.body)).generationConfig.thinkingConfig))
      .toEqual([{ thinkingLevel: probe ? 'MINIMAL' : 'LOW' }, undefined]);
    expect(calls[0][1]?.signal).toBe(calls[1][1]?.signal);
  });

  it.each([
    ['gemini-3.6-flash', { thinkingLevel: 'MINIMAL' }],
    ['gemini-2.5-flash-lite', { thinkingBudget: 0 }],
    ['gemini-3.1-pro-preview', { thinkingLevel: 'LOW' }],
    [NEON_MODEL, { thinkingLevel: 'LOW' }],
    ['gemini/custom', undefined],
  ])('精翻 %s 不混传思考档位和预算', async (model, expected) => {
    const mock = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({
      error: { status: 'INVALID_ARGUMENT', message: 'Invalid responseSchema' },
    }, { status: 400 }));
    vi.stubGlobal('fetch', mock);
    await expect(translateGeminiChunk({ ...settings, model }, video, chunk)).rejects.toThrow('输出格式');
    expect(mock).toHaveBeenCalledOnce();
    expect(JSON.parse(String(mock.mock.calls[0][1]?.body)).generationConfig.thinkingConfig).toEqual(expected);
  });

  it('模型列表即使还有后续令牌也只读两页', async () => {
    const mock = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ nextPageToken: 'more' }));
    vi.stubGlobal('fetch', mock);
    await expect(listGenerateContentModels('key')).resolves.toEqual([]);
    expect(mock).toHaveBeenCalledTimes(2);
  });

  it.each([
    [400, 'API_KEY_INVALID', 'API Key 无效'],
    [401, '', 'API Key 无效'],
    [403, '', 'API Key 无效'],
    [404, '', '模型名称不存在'],
    [400, 'Model does not exist', '模型名称不存在'],
    [400, 'Bad request', 'Gemini 拒绝了请求'],
  ])('将生成请求的 HTTP %i 映射成可读提示且不重试', async (status, body, message) => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(catalog(settings.model))
      .mockResolvedValueOnce(new Response(body, { status }));
    vi.stubGlobal('fetch', fetchMock);
    const result = testGeminiConnection(settings.apiKey, settings.model);
    await expect(result).rejects.toThrow(message);
    await expect(result).rejects.toThrow(`模型: ${settings.model}，HTTP ${status}`);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('精翻时为模型 404 提供测试连接入口及诊断', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({
      error: { status: 'NOT_FOUND', message: `Rejected ${settings.apiKey}` },
    }, { status: 404 })));
    const error = await translateGeminiChunk(settings, video, chunk).catch((reason: Error) => reason);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(`模型: ${settings.model}，HTTP 404: NOT_FOUND`);
    expect((error as Error).message).toContain('「测试连接」');
    expect((error as Error).message).not.toContain(settings.apiKey);
  });
});

describe('Gemini 模型发现', () => {
  it('用请求头认证，遍历分页并只返回支持生成内容的模型', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({
        nextPageToken: 'next+page',
        models: [
          { name: 'models/gemini-text', displayName: 'Gemini Text', supportedGenerationMethods: ['generateContent'] },
          { name: 'models/gemini-embedding', supportedGenerationMethods: ['embedContent'] },
          { name: 'models/gemini-live', supportedGenerationMethods: 'generateContent' },
          { supportedGenerationMethods: ['generateContent'] },
        ],
      }))
      .mockResolvedValueOnce(catalog(NEON_MODEL, 'gemini-text'));
    vi.stubGlobal('fetch', fetchMock);

    await expect(listGenerateContentModels(` ${settings.apiKey} `)).resolves.toEqual([
      { id: 'gemini-text', displayName: 'Gemini Text' },
      { id: NEON_MODEL, displayName: NEON_MODEL },
    ]);
    expect(fetchMock.mock.calls.map(([url, options]) => [url, options?.method, options?.headers])).toEqual([
      [`${baseUrl}?pageSize=100`, 'GET', { 'x-goog-api-key': settings.apiKey }],
      [`${baseUrl}?pageSize=100&pageToken=next%2Bpage`, 'GET', { 'x-goog-api-key': settings.apiKey }],
    ]);
  });

  it.each([
    [[FLASH_MODEL, 'gemini-9-flash', NEON_MODEL], NEON_MODEL, NEON_MODEL],
    [['gemini-9-flash', FLASH_MODEL, NEON_MODEL], 'gemini-missing', FLASH_MODEL],
    [['gemini-3.9-flash', 'gemini-3.10-flash-lite', 'gemini-4-hydrogen'], 'missing', 'gemini-3.10-flash-lite'],
    [['gemini-9-flash-tts', 'gemini-9-flash-image', 'gemini-9-flash-audio', 'gemini-9-flash-live',
      'gemini-9-flash-embedding', NEON_MODEL, 'gemini-4-hydrogen'], 'missing', 'gemini-4-hydrogen'],
    [['gemini-9-pro', NEON_MODEL], 'missing', NEON_MODEL],
    [['gemini-5-nano-banana-3', 'gemini-3-pro', 'gemini-4-carbon', 'gemini-pro-latest'], 'missing', 'gemini-4-carbon'],
    [['third-party', 'gemini-9-image'], 'missing', 'third-party'],
    [[], 'missing', undefined],
  ])('按优先级挑选模型 %#', (ids, requested, expected) => {
    expect(pickFallbackModel(modelOptions(...ids), requested)).toBe(expected);
  });

  it('命中已选模型时仅探活该模型并返回完整列表', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(catalog(FLASH_MODEL, NEON_MODEL))
      .mockResolvedValueOnce(new Response(null));
    vi.stubGlobal('fetch', fetchMock);
    await expect(testGeminiConnection(settings.apiKey, NEON_MODEL)).resolves.toEqual({
      ok: true, model: NEON_MODEL, availableModels: modelOptions(FLASH_MODEL, NEON_MODEL),
    });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      `${baseUrl}?pageSize=100`, `${baseUrl}/${NEON_MODEL}:generateContent`,
    ]);
  });

  it('选中模型不在列表时探活自动回退的模型', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(catalog(NEON_MODEL, FLASH_MODEL))
      .mockResolvedValueOnce(new Response(null));
    vi.stubGlobal('fetch', fetchMock);
    await expect(testGeminiConnection(settings.apiKey, 'gemini-missing')).resolves.toEqual({
      ok: true, model: FLASH_MODEL, fallbackFrom: 'gemini-missing', availableModels: modelOptions(NEON_MODEL, FLASH_MODEL),
    });
    expect(fetchMock.mock.calls[1][0]).toBe(`${baseUrl}/${FLASH_MODEL}:generateContent`);
  });

  it('模型列表接口失败时报告 HTTP 状态和所选模型，隐藏回显的 Key', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      error: { status: 'PERMISSION_DENIED', message: `Rejected ${settings.apiKey}` },
    }, { status: 403 }));
    vi.stubGlobal('fetch', fetchMock);
    const error = await testGeminiConnection(settings.apiKey, FLASH_MODEL).catch((reason: Error) => reason);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('GET /v1beta/models，HTTP 403: PERMISSION_DENIED');
    expect((error as Error).message).toContain(`所选模型: ${FLASH_MODEL}`);
    expect((error as Error).message).not.toContain(settings.apiKey);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('探活失败时报实际回退模型及 HTTP 状态', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>()
      .mockResolvedValueOnce(catalog(NEON_MODEL))
      .mockResolvedValueOnce(Response.json({ error: { status: 'NOT_FOUND' } }, { status: 404 })));
    await expect(testGeminiConnection(settings.apiKey, FLASH_MODEL)).rejects.toThrow(
      `模型: ${NEON_MODEL}，HTTP 404: NOT_FOUND`,
    );
  });

  it('模型目录为空时跳过探活', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(Response.json({}));
    vi.stubGlobal('fetch', fetchMock);
    await expect(testGeminiConnection(settings.apiKey, NEON_MODEL)).rejects.toThrow(
      `当前项目没有支持生成内容的 Gemini API 模型（模型: ${NEON_MODEL}）`,
    );
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});

describe('拥堵备选模型', () => {
  it.each([
    [[], 'gemini-3.8-flash-lite'],
    [['gemini-3.8-flash-lite'], 'gemini-3.9-flash'],
    [['gemini-3.8-flash-lite', 'gemini-3.9-flash'], 'gemini-4-hydrogen'],
    [['gemini-3.8-flash-lite', 'gemini-3.9-flash', 'gemini-4-hydrogen'], NEON_MODEL],
    [['gemini-3.8-flash-lite', 'gemini-3.9-flash', 'gemini-4-hydrogen', NEON_MODEL], 'gemini-6-pro'],
    [['gemini-3.8-flash-lite', 'gemini-3.9-flash', 'gemini-4-hydrogen', NEON_MODEL, 'gemini-6-pro'], undefined],
  ])('按优先级挑选可用稳定模型，跳过专用、预览与已排除模型 %#', (excluded, expected) => {
    expect(pickCongestionFallbackModel(modelOptions(
      'gemini-9-flash-tts', 'gemini-9-flash-live', 'gemini-9-flash-preview', 'gemini-9-image', 'third-party',
      NEON_MODEL, 'gemini-6-pro', 'gemini-3.9-flash', 'gemini-4-hydrogen', 'gemini-3.8-flash-lite',
    ), excluded)).toBe(expected);
  });
});

it('SSE 事件间拆分模型 JSON，流未结束时交付首句，截断时报错', async () => {
  let output!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(controller) { output = controller; } });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body)));
  const emit = vi.fn();
  const result = translateGeminiChunk(settings, video, chunk, false, emit);
  for (const text of ['{"it', 'ems":[', JSON.stringify(items[0]), ',{']) {
    const data = JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] });
    output.enqueue(new TextEncoder().encode('data: ' + data + '\r\n\r\n'));
  }
  await vi.waitFor(() => expect(emit).toHaveBeenCalledExactlyOnceWith(items[0]));
  output.close();
  await expect(result).rejects.toMatchObject({ kind: 'output' });
});

it.each([false, true])('45 秒空闲超时按字节重置，最长 180 秒，持续心跳=%s', async heartbeats => {
  vi.useFakeTimers();
  let output!: ReadableStreamDefaultController<Uint8Array>;
  let signal!: AbortSignal;
  vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
    signal = init.signal;
    return new Response(new ReadableStream<Uint8Array>({ start(controller) {
      output = controller;
      signal.addEventListener('abort', () => controller.error(signal.reason));
    } }));
  }));
  const result = expect(translateGeminiChunk(settings, video, chunk)).rejects.toThrow('超时');
  for (let i = 0; i < (heartbeats ? 4 : 1); i++) {
    await vi.advanceTimersByTimeAsync(40_000);
    output.enqueue(new TextEncoder().encode(': keepalive\n\n'));
  }
  await vi.advanceTimersByTimeAsync(heartbeats ? 19_999 : 44_999);
  expect(signal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await result;
  expect(signal.aborted).toBe(true);
});

it.each([[429, 'limit: 0', false], [429, 'RPM exhausted', true], [503, 'Overloaded', undefined]])(
  '流内错误保留脱敏原文和 RetryInfo %#', async (code, message, retryable) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(stream({ error: {
      code, message: String(message) + ' ' + settings.apiKey,
      details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '8s' }],
    } })));
    const result = translateGeminiChunk(settings, video, chunk);
    await expect(result).rejects.toMatchObject({
      status: code, retryable, retryDelayMs: 8000, message: expect.stringContaining(message + ' 〔已隐藏〕'),
    });
  },
);

it('取消精翻同时中止 fetch 和正在等待字节的 SSE reader', async () => {
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({ cancel });
  const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(body));
  vi.stubGlobal('fetch', fetchMock);
  const controller = new AbortController();
  const pending = translateGeminiChunk(settings, video, chunk, false, undefined, controller.signal);
  await vi.waitFor(() => expect(body.locked).toBe(true));
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
  expect(cancel).toHaveBeenCalledOnce();
});
