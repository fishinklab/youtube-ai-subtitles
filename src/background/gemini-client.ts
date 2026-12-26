import { IncrementalCueJsonParser, readSse, type RawCue } from '../shared/stream-parser';
import { isRecord } from '../shared/json3-parser';
import { buildTranslationPrompt } from '../shared/prompt';
import { FLASH_MODEL, NEON_MODEL } from '../shared/settings';
import type { CaptionChunk, GeminiConnection, ModelOption, UserSettings, VideoMeta } from '../shared/types';

type GeminiFailure = 'request' | 'transient' | 'output';
type GeminiSettings = Pick<UserSettings, 'apiKey' | 'model'>;

interface GeminiErrorOptions {
  unsupportedThinking?: boolean;
  retryable?: boolean;
  retryDelayMs?: number;
}

export class GeminiError extends Error {
  readonly unsupportedThinking?: boolean;
  readonly retryable?: boolean;
  readonly retryDelayMs?: number;

  constructor(message: string, readonly kind: GeminiFailure, readonly status?: number, options: GeminiErrorOptions = {}) {
    super(message);
    this.name = 'GeminiError';
    this.unsupportedThinking = options.unsupportedThinking;
    this.retryable = options.retryable;
    this.retryDelayMs = options.retryDelayMs;
  }
}

const RETRYABLE_STATUS = new Set([429, 500, 503]);
const TEST_TIMEOUT_MS = 10_000;
const TRANSLATION_TIMEOUT_MS = 180_000;
const IDLE_TIMEOUT_MS = 45_000;

function thinkingConfig(model: string, probe: boolean) {
  if (/^gemini-[34](?:\.|-)/u.test(model)) {
    // 3.8 Flash 和 4 系列的精翻最低支持 LOW，避免分段请求反复触发 400。
    const useLow = /-pro(?:-|$)/u.test(model)
      || (!probe && (model.startsWith('gemini-4') || model.startsWith('gemini-3.8-') || !model.includes('flash')));
    return { thinkingLevel: useLow ? 'LOW' : 'MINIMAL' };
  }
  if (/^gemini-2\.5-flash(?:-|$)/u.test(model)) return { thinkingBudget: 0 };
}

const MODELS_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
const GOOGLE_ERROR_STATUS = /^(?:INVALID_ARGUMENT|FAILED_PRECONDITION|UNAUTHENTICATED|PERMISSION_DENIED|NOT_FOUND|RESOURCE_EXHAUSTED|INTERNAL|UNAVAILABLE|DEADLINE_EXCEEDED)$/u;
const API_KEY_FAILURE = /\bAPI_KEY_(?:INVALID|EXPIRED|SERVICE_BLOCKED|HTTP_REFERRER_BLOCKED|IP_ADDRESS_BLOCKED)\b|api key (?:not valid|invalid|expired)/iu;
const SPECIALIZED_MODEL = /(?:^|[-_])(?:tts|image|audio|embedding|live|vision|robotics|computer-use|nano-banana|speech|video)(?:[-_]|$)/iu;
const UNSTABLE_MODEL = /(?:^|[-_])(?:preview|experimental|exp|alpha|beta)(?:[-_]|$)/iu;
const VERSIONED_GEMINI = /^gemini-(\d+(?:\.\d+)*)-/u;
const modelVersionOrder = new Intl.Collator('en', { numeric: true });

function redactCredentials(text: string, apiKey: string): string {
  const key = apiKey.trim();
  text = text.replace(/AIza[\w-]{35}/gu, '〔已隐藏〕');
  for (const secret of new Set([key, encodeURIComponent(key)])) {
    if (secret) text = text.replaceAll(secret, '〔已隐藏〕');
  }
  return text;
}

function modelContext(model: string, apiKey: string) {
  return `模型: ${redactCredentials(model, apiKey).slice(0, 120) || '未指定'}`;
}

function numericValue(value: unknown): number | undefined {
  const number = typeof value === 'string' && /^\d+(?:\.\d+)?$/u.test(value) ? Number(value) : value;
  if (typeof number === 'number' && Number.isFinite(number) && number >= 0) return number;
}

function durationToMs(value: unknown): number | undefined {
  if (typeof value === 'string') {
    const seconds = numericValue(value.match(/^(\d+(?:\.\d+)?)s$/u)?.[1]);
    if (seconds !== undefined && Number.isFinite(seconds * 1000)) return seconds * 1000;
  } else if (isRecord(value) && (value.seconds !== undefined || value.nanos !== undefined)) {
    const seconds = numericValue(value.seconds ?? 0);
    const nanos = numericValue(value.nanos ?? 0);
    if (seconds !== undefined && nanos !== undefined && Number.isInteger(seconds) &&
        Number.isInteger(nanos) && nanos < 1e9 && Number.isFinite(seconds * 1000)) {
      return seconds * 1000 + nanos / 1e6;
    }
  }
}

function parseRetryDelay(details: Record<string, unknown>[], retryAfter: string | null, message: string) {
  for (const detail of details) {
    if (typeof detail['@type'] === 'string' && detail['@type'].includes('RetryInfo')) {
      const ms = durationToMs(detail.retryDelay);
      if (ms !== undefined) return ms;
    }
  }
  return durationToMs(retryAfter === null ? undefined : `${retryAfter.trim()}s`)
    ?? durationToMs(message.match(/Please retry in (\d+(?:\.\d+)?s)/iu)?.[1]);
}

async function httpError(response: Response, context: string, apiKey: string): Promise<GeminiError> {
  const status = response.status;
  const body = await response.text().catch(() => '');
  let error: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(body.trimStart().replace(/^data:\s*/u, ''));
    const payload = Array.isArray(parsed) ? parsed[0] : parsed;
    if (isRecord(payload) && isRecord(payload.error)) error = payload.error;
  } catch {
    // 非 JSON 响应仍能用 HTTP 状态和固定原因诊断。
  }
  const code = typeof error.status === 'string' && GOOGLE_ERROR_STATUS.test(error.status) ? error.status : undefined;
  const original = typeof error.message === 'string' ? error.message : '';
  const details = Array.isArray(error.details) ? error.details.filter(isRecord) : [];
  const unsupportedThinking = status === 400 && code === 'INVALID_ARGUMENT' && !API_KEY_FAILURE.test(body)
    && (!original || /thinking|\bminimal\b|reasoning/iu.test(body) || /invalid argument\.?$/iu.test(original));
  const safeOriginal = redactCredentials(original, apiKey).replace(/\s+/gu, ' ').trim();
  const detail = `（${context}，HTTP ${status}${code ? `: ${code}` : ''}${safeOriginal ? `；原始信息: ${safeOriginal}` : ''}）`;
  const kind = RETRYABLE_STATUS.has(status) ? 'transient' : 'request';
  let retryable: boolean | undefined;
  const retryDelayMs = parseRetryDelay(details, response.headers.get('Retry-After'), original);
  let message = 'Gemini 请求失败';
  if (status === 401 || status === 403 || (status === 400 && API_KEY_FAILURE.test(body))) {
    message = 'API Key 无效或未开通 Gemini API 权限';
  } else if (status === 404 && context !== 'GET /v1beta/models') {
    message = '模型名称不存在，或当前模型不支持生成内容';
  } else if (status === 400 && /model[^\n]{0,100}(?:not found|does not exist|not supported)/iu.test(body)) {
    message = '模型名称不存在，或当前模型不支持生成内容';
  } else if (status === 400 && /response_?schema|response_?mime_?type/iu.test(body)) {
    message = 'Gemini 不接受当前字幕输出格式，请切换模型';
  } else if (status === 400) {
    message = 'Gemini 拒绝了请求，请检查模型及输出格式';
  } else if (status === 429) {
    const violations = details
      .filter((entry) => typeof entry['@type'] === 'string' && entry['@type'].includes('QuotaFailure'))
      .flatMap((entry) => Array.isArray(entry.violations) ? entry.violations.filter(isRecord) : [entry]);
    const quotaText = [original, ...violations.flatMap((violation) => Object.values(violation))
      .filter((value) => typeof value === 'string')].join('\n');
    const zeroQuota = /limit:\s*0\b/iu.test(quotaText) ||
      violations.some(({ quotaValue }) => quotaValue === 0 || quotaValue === '0');
    const dailyQuota = /per[\s_-]*day|(?:^|[^a-z])rpd(?:[^a-z]|$)|daily/iu.test(quotaText);
    retryable = !zeroQuota && !dailyQuota;
    if (zeroQuota) {
      message = '当前项目该模型配额为 0（常见于 Key 未绑定 Google Cloud Billing 或所在地区受限），请先在 AI Studio 确认已绑定计费项目或切换其他可用模型';
    } else if (dailyQuota) {
      message = '今日请求配额（RPD）已达上限，请绑定 Cloud Billing 或等到美国太平洋时间午夜重置后再试';
    } else {
      message = /per[\s_-]*minute|\brpm\b/iu.test(quotaText)
        ? 'Gemini 每分钟配额已达上限（RPM），请稍后再试' : 'Gemini 暂时触发限流，请稍后再试';
    }
  } else if (kind === 'transient') {
    message = 'Gemini 服务暂时不可用，请稍后再试';
  }
  return new GeminiError(`${message}${detail}。`, kind, status, { unsupportedThinking, retryable, retryDelayMs });
}

async function generateContent(
  settings: GeminiSettings, payload: { generationConfig: object; contents: object[]; systemInstruction?: object },
  signal: AbortSignal, stream = false,
): Promise<Response> {
  const apiKey = settings.apiKey.trim();
  const model = settings.model.trim();
  if (!apiKey) throw new GeminiError('请先在扩展设置中填写 Gemini API Key。', 'request');
  if (!model) throw new GeminiError('请先在扩展设置中填写 Gemini 模型名称。', 'request');

  const context = modelContext(model, apiKey);
  const url = `${MODELS_URL}/${encodeURIComponent(model)}:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`;
  let thinking = thinkingConfig(model, !stream);
  for (;;) {
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify({
          ...payload, generationConfig: { ...payload.generationConfig, thinkingConfig: thinking },
        }),
        redirect: 'error',
        signal,
      });
    } catch {
      if (signal.aborted) throw new GeminiError(`连接 Gemini 超时（${context}），请检查网络后重试。`, 'transient');
      throw new GeminiError(`无法连接 Gemini，请检查网络后重试（${context}）。`, 'transient');
    }

    if (response.ok) return response;
    const error = await httpError(response, context, apiKey);
    if (!thinking || !error.unsupportedThinking || signal.aborted) throw error;
    // 思考参数不兼容时只移除一次配置，并复用原截止时间。
    thinking = undefined;
  }
}

export async function listGenerateContentModels(apiKey: string, signal = AbortSignal.timeout(TEST_TIMEOUT_MS)): Promise<ModelOption[]> {
  const key = apiKey.trim();
  if (!key) throw new GeminiError('请先在扩展设置中填写 Gemini API Key。', 'request');

  const url = new URL(MODELS_URL);
  url.searchParams.set('pageSize', '100');
  const context = 'GET /v1beta/models';
  const models = new Map<string, ModelOption>();
  let secondPage = false;
  for (;;) {
    let response: Response;
    try {
      response = await fetch(url.href, {
        method: 'GET',
        headers: { 'x-goog-api-key': key },
        redirect: 'error',
        signal,
      });
    } catch {
      if (signal.aborted) throw new GeminiError(`获取 Gemini 模型列表超时（${context}）。`, 'transient');
      throw new GeminiError(`无法获取 Gemini 模型列表，请检查网络后重试（${context}）。`, 'transient');
    }
    if (!response.ok) throw await httpError(response, context, key);
    const page: unknown = await response.json().catch(() => null);
    if (signal.aborted) throw new GeminiError(`获取 Gemini 模型列表超时（${context}）。`, 'transient');
    if (!isRecord(page) || (page.models !== undefined && !Array.isArray(page.models))) {
      throw new GeminiError(`Gemini 模型列表格式无效（${context}，HTTP ${response.status}）。`, 'output', response.status);
    }
    for (const entry of page.models ?? []) {
      if (!isRecord(entry) || typeof entry.name !== 'string' ||
          !Array.isArray(entry.supportedGenerationMethods) ||
          !entry.supportedGenerationMethods.includes('generateContent')) continue;
      const id = entry.name.replace(/^models\//u, '').trim();
      if (id && !models.has(id)) {
        models.set(id, { id, displayName: typeof entry.displayName === 'string' ? entry.displayName : id });
      }
    }
    if (secondPage) return [...models.values()];
    const token = page.nextPageToken;
    if (typeof token !== 'string' || !token) return [...models.values()];
    secondPage = true;
    url.searchParams.set('pageToken', token);
  }
}

function rankTextGeminiModels(ids: string[]) {
  return ids.filter((id) => id.startsWith('gemini-') && !SPECIALIZED_MODEL.test(id))
    .map((id) => ({ id, version: id.match(VERSIONED_GEMINI)?.[1] ?? '' }))
    .sort((a, b) => modelVersionOrder.compare(b.version, a.version));
}

export function pickFallbackModel(availableModels: readonly ModelOption[], requestedModel: string): string | undefined {
  const ids = availableModels.map(({ id }) => id);
  if (ids.includes(requestedModel)) return requestedModel;
  if (ids.includes(FLASH_MODEL)) return FLASH_MODEL;

  const textGeminiModels = rankTextGeminiModels(ids);

  return textGeminiModels.find(({ id, version }) => version && /(?:^|-)flash(?:-|$)/u.test(id))?.id
    ?? ['gemini-4-hydrogen', NEON_MODEL].find((id) => ids.includes(id))
    ?? textGeminiModels[0]?.id
    ?? ids[0];
}

export function pickCongestionFallbackModel(
  availableModels: readonly ModelOption[], excludedModels: Iterable<string>,
): string | undefined {
  const excluded = new Set(excludedModels);
  const candidates = rankTextGeminiModels(availableModels.map(({ id }) => id)
    .filter((id) => !excluded.has(id) && !UNSTABLE_MODEL.test(id))).map(({ id }) => id);
  return candidates.find((id) => id === 'gemini-3.8-flash-lite')
    ?? candidates.find((id) => /(?:^|-)flash(?:-|$)/u.test(id))
    ?? ['gemini-4-hydrogen', NEON_MODEL].find((id) => candidates.includes(id))
    ?? candidates[0];
}

export async function translateGeminiChunk(
  settings: GeminiSettings, video: VideoMeta, chunk: CaptionChunk, retry = false, onCue?: (cue: RawCue) => void,
  signal?: AbortSignal,
): Promise<unknown[]> {
  const { systemInstruction, userPrompt, responseSchema } = buildTranslationPrompt(video, chunk, retry);
  const parser = new IncrementalCueJsonParser(cue => onCue?.(cue));
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.throwIfAborted();
  signal?.addEventListener('abort', abort, { once: true });
  const deadline = setTimeout(abort, TRANSLATION_TIMEOUT_MS);
  let idle: ReturnType<typeof setTimeout> | undefined;
  const resetIdle = () => {
    clearTimeout(idle);
    idle = setTimeout(abort, IDLE_TIMEOUT_MS);
  };
  resetIdle();
  try {
    const response = await generateContent(settings, {
      systemInstruction: { parts: [{ text: systemInstruction }] },
      contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
      generationConfig: { responseMimeType: 'application/json', responseSchema, temperature: 0.2 },
    }, controller.signal, true);
    if (!response.body) throw new GeminiError('Gemini 返回空字幕流。', 'output');
    for await (const event of readSse(response.body, resetIdle, controller.signal)) {
      if (isRecord(event?.error)) {
        const code = event.error.code;
        const status = Number.isInteger(code) && code >= 400 && code <= 599 ? code : 500;
        throw await httpError(Response.json(event, { status }), modelContext(settings.model, settings.apiKey), settings.apiKey);
      }
      const candidate = event?.candidates?.[0];
      for (const part of candidate?.content?.parts ?? []) {
        if (!part.thought && typeof part.text === 'string') parser.push(part.text);
      }
      if (candidate?.finishReason && candidate.finishReason !== 'STOP') {
        throw new GeminiError('Gemini 提前结束了字幕输出。', 'output');
      }
    }
    return parser.finish();
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof GeminiError) {
      if (error.status === 404) {
        throw new GeminiError(`${error.message}请在扩展弹窗点击「测试连接」，自动匹配可用模型。`, error.kind, error.status, error);
      }
      throw error;
    }
    throw new GeminiError(controller.signal.aborted ? '读取 Gemini 精翻结果超时。' : 'Gemini 字幕流中断或结构不完整。', 'output');
  } finally {
    clearTimeout(idle);
    signal?.removeEventListener('abort', abort);
    clearTimeout(deadline);
  }
}

export async function testGeminiConnection(apiKey: string, requestedModel: string): Promise<{ ok: true } & GeminiConnection> {
  const requested = requestedModel.trim();
  const context = modelContext(requested, apiKey);
  const deadline = AbortSignal.timeout(TEST_TIMEOUT_MS);
  const availableModels = await listGenerateContentModels(apiKey, deadline).catch((error: unknown) => {
    if (error instanceof GeminiError) {
      throw new GeminiError(`${error.message}（所选${context}）`, error.kind, error.status, error);
    }
    throw error;
  });
  const model = pickFallbackModel(availableModels, requested);
  if (!model) throw new GeminiError(`当前项目没有支持生成内容的 Gemini API 模型（${context}）。`, 'request');

  const response = await generateContent({ apiKey, model }, {
    contents: [{ role: 'user', parts: [{ text: 'Reply OK' }] }],
    generationConfig: { maxOutputTokens: 16 },
  }, deadline);
  await response.body?.cancel().catch(() => {});
  return { ok: true, model, ...(model !== requested ? { fallbackFrom: requested } : {}), availableModels };
}
