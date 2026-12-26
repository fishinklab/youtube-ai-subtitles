import './style.css';
import { CACHE_CHANGED_KEY, CACHE_CLEARED_KEY, TASK_CENTER_STORAGE_KEY, type CompletedTrackSummary, type TaskItem } from '../shared/types';
import { defaultPage, relativeTime, runAction, taskStatus, type CardAction } from './logic';
import { loadSettings, resolveGeminiModel, saveSettings } from '../shared/settings';
import type { BackgroundRequest, GeminiConnection, RuntimeResult, UserSettings } from '../shared/types';
import { CONNECTION_LABELS, connectionFallback, readModelSelection, validateApiKey } from './logic';
import type { ConnectionState, ModelSettings } from './logic';

const form = document.querySelector<HTMLFormElement>('#connection-form')!;
const keyInput = document.querySelector<HTMLInputElement>('#api-key')!;
const toggleKey = document.querySelector<HTMLButtonElement>('#toggle-key')!;
const testButton = document.querySelector<HTMLButtonElement>('#test-connection')!;
const customInput = document.querySelector<HTMLInputElement>('#custom-model')!;
const availableModels = document.querySelector<HTMLDataListElement>('#available-models')!;
const presets = [...document.querySelectorAll<HTMLInputElement>('input[name="preset-model"]')];
const modelHint = document.querySelector<HTMLElement>('#model-hint')!;
const modeSelect = document.querySelector<HTMLSelectElement>('#subtitle-mode')!;
const orderSelect = document.querySelector<HTMLSelectElement>('#subtitle-order')!;
const statusText = document.querySelector<HTMLElement>('#status-text')!;
const connectionFeedback = document.querySelector<HTMLElement>('#connection-feedback')!;
const settingsFeedback = document.querySelector<HTMLElement>('#settings-feedback')!;
const cacheFeedback = document.querySelector<HTMLElement>('#cache-feedback')!;
const cacheCount = document.querySelector<HTMLElement>('#cache-count')!;
const clearButton = document.querySelector<HTMLButtonElement>('#clear-cache')!;

const chromeApi = globalThis.chrome;
const runtime = chromeApi?.runtime?.id ? chromeApi.runtime : undefined;
const storage = runtime ? chromeApi.storage?.local : undefined;
const sessionStorage = runtime ? chromeApi.storage?.session : undefined;
const testResultKey = 'geminiConnectionTest';

interface ConnectionCheck {
  fingerprint: string;
  state: 'connected' | 'failed';
  message?: string;
}

function showFeedback(element: HTMLElement, message = '', tone: 'success' | 'error' = 'error') {
  element.dataset.tone = tone;
  element.textContent = message;
  element.hidden = !message;
}

function showConnection(state: ConnectionState, message?: string) {
  statusText.parentElement!.dataset.state = state;
  statusText.textContent = CONNECTION_LABELS[state];
  showFeedback(connectionFeedback, message, state === 'connected' ? 'success' : 'error');
}

function selectedModel(): Required<ModelSettings> {
  return { model: presets.find((radio) => radio.checked)!.value, customModel: customInput.value.trim() };
}

function updateModelHint() {
  const active = Boolean(customInput.value.trim());
  customInput.toggleAttribute('data-active', active);
  modelHint.textContent = active ? '优先使用自定义模型' : '可随时切换';
}

function applyModelSelection(model: Required<ModelSettings>) {
  for (const radio of presets) radio.checked = radio.value === model.model;
  customInput.value = model.customModel;
  updateModelHint();
}

function connectionConfig() {
  return { key: keyInput.value.trim(), model: resolveGeminiModel(selectedModel()) };
}

function testInput() {
  return JSON.stringify(connectionConfig());
}

let activeInput = testInput();

function refreshConnection() {
  const next = testInput();
  if (activeInput === next) return;
  activeInput = next;
  keyInput.removeAttribute('aria-invalid');
  showConnection(keyInput.value.trim() ? 'untested' : 'unconfigured');
}

async function fingerprint(input: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function persist(updates: Partial<UserSettings>) {
  if (!storage) return;
  void saveSettings(updates, storage).catch(() => {
    showFeedback(settingsFeedback, '未能保存设置，请重新打开扩展后重试。');
  });
}

async function send<T extends object>(request: BackgroundRequest): Promise<T> {
  if (!runtime) throw new Error('请在 Chrome 扩展弹窗中使用此功能。');
  let response: RuntimeResult<T> | undefined;
  try {
    response = await runtime.sendMessage<BackgroundRequest, RuntimeResult<T>>(request);
  } catch {
    throw new Error('无法连接扩展后台，请重新加载扩展后重试。');
  }
  if (!response) throw new Error('扩展后台未响应，请稍后重试。');
  if (!response.ok) throw new Error(response.message);
  return response;
}

async function testConnection(event: SubmitEvent) {
  event.preventDefault();
  if (testButton.disabled) return;
  const result = validateApiKey(keyInput.value);
  if (result.error) {
    showConnection(result.key ? 'failed' : 'unconfigured', result.error);
    keyInput.setAttribute('aria-invalid', 'true');
    keyInput.focus();
    return;
  }
  if (!storage) {
    showFeedback(connectionFeedback, '请在 Chrome 扩展弹窗中测试连接。');
    return;
  }

  const input = testInput();
  const modelSettings = selectedModel();
  testButton.disabled = true;
  showConnection('testing');

  try {
    await saveSettings({ apiKey: result.key, ...modelSettings }, storage);
  } catch {
    if (input === testInput()) showConnection('failed', '未能保存 API Key 和模型，请重试。');
    testButton.disabled = false;
    return;
  }

  let state: ConnectionCheck['state'] = 'connected';
  let message: string | undefined;
  try {
    const connection = await send<GeminiConnection>({
      type: 'TEST_GEMINI_CONNECTION', apiKey: result.key, model: resolveGeminiModel(modelSettings),
    });
    if (keyInput.value.trim() === result.key) {
      availableModels.replaceChildren(...connection.availableModels.map(({ id, displayName }) => new Option(displayName, id)));
    }
    if (input !== testInput()) return;
    const fallback = connectionFallback(connection);
    if (fallback) {
      applyModelSelection(fallback.selection);
      activeInput = testInput();
      message = fallback.message;
    }
  } catch (error) {
    state = 'failed';
    message = error instanceof Error ? error.message : '连接 Gemini 失败，请稍后重试。';
  } finally {
    testButton.disabled = false;
  }

  if (state === 'failed' && input !== testInput()) return;
  showConnection(state, message);
  if (sessionStorage) {
    // 只记住测试对应的配置摘要。Key 本身仅保存在 chrome.storage.local。
    void fingerprint(testInput()).then((digest) => sessionStorage.set({
      [testResultKey]: { fingerprint: digest, state, message } satisfies ConnectionCheck,
    })).catch(() => {});
  }
}

async function restoreSettings() {
  if (!storage) return;
  const body = document.querySelector<HTMLElement>('#settings')!;
  body.inert = true;
  try {
    const settings = await loadSettings(storage);
    keyInput.value = settings.apiKey;
    showPage(defaultPage(settings.apiKey));
    applyModelSelection(readModelSelection(settings));
    modeSelect.value = settings.mode;
    orderSelect.value = settings.chineseFirst ? 'chinese-first' : 'english-first';
    refreshConnection();
  } catch {
    showFeedback(settingsFeedback, '未能读取本地设置，请重新打开扩展后重试。');
    return;
  } finally {
    body.inert = false;
  }

  if (!sessionStorage || !keyInput.value.trim()) return;
  const input = testInput();
  try {
    const [stored, digest] = await Promise.all([sessionStorage.get(testResultKey), fingerprint(input)]);
    const record = stored[testResultKey] as ConnectionCheck | undefined;
    if (!testButton.disabled && input === testInput() && record?.fingerprint === digest) {
      showConnection(record.state, record.message);
    }
  } catch {
    // 会话记录不可用时保留待测试状态。
  }
}

async function refreshCacheCount() {
  try {
    const result = await send<{ count: number }>({ type: 'GET_CACHE_STATS' });
    cacheCount.textContent = `本地字幕缓存：${result.count} 条视频`;
  } catch {
    cacheCount.textContent = '本地字幕缓存：读取失败';
  }
}

async function clearCache() {
  clearButton.disabled = true;
  showFeedback(cacheFeedback);
  try {
    await send({ type: 'CLEAR_CACHE' });
    cacheCount.textContent = '本地字幕缓存：0 条视频';
    showFeedback(cacheFeedback, '已清空本地字幕缓存。', 'success');
    await refreshCacheCount();
  } catch (error) {
    showFeedback(cacheFeedback, error instanceof Error ? error.message : '清空缓存失败，请重试。');
  } finally {
    clearButton.disabled = false;
  }
}

form.addEventListener('submit', (event) => void testConnection(event));
toggleKey.addEventListener('click', () => {
  const visible = keyInput.type === 'password';
  keyInput.type = visible ? 'text' : 'password';
  toggleKey.setAttribute('aria-label', visible ? '隐藏 API Key' : '显示 API Key');
});
keyInput.addEventListener('input', () => {
  availableModels.replaceChildren();
  keyInput.removeAttribute('aria-invalid');
  showFeedback(connectionFeedback);
  refreshConnection();
});
keyInput.addEventListener('change', () => persist({ apiKey: keyInput.value.trim() }));

for (const radio of presets) {
  radio.addEventListener('change', () => {
    refreshConnection();
    persist(selectedModel());
  });
}

customInput.addEventListener('input', () => {
  updateModelHint();
  refreshConnection();
  persist(selectedModel());
});

modeSelect.addEventListener('change', () => {
  const mode = modeSelect.value;
  if (mode === 'bilingual' || mode === 'chinese' || mode === 'english') persist({ mode });
});
orderSelect.addEventListener('change', () => persist({ chineseFirst: orderSelect.value === 'chinese-first' }));
clearButton.addEventListener('click', () => void clearCache());

const tabs = document.querySelectorAll<HTMLButtonElement>('nav button');
const feedback = document.getElementById('task-feedback')!;
const active = document.getElementById('active')!;
const completed = document.getElementById('completed')!;
const badge = document.getElementById('badge')!;

function showPage(page: string) {
  for (const tab of tabs) {
    const id = tab.getAttribute('aria-controls')!;
    tab.setAttribute('aria-pressed', String(id === page));
    document.getElementById(id)!.hidden = id !== page;
  }
}
for (const tab of tabs) tab.onclick = () => showPage(tab.getAttribute('aria-controls')!);

type Item = TaskItem | CompletedTrackSummary;
function lastSeen(item: CompletedTrackSummary) {
  return Math.max(item.lastAccessAt, item.completedAt);
}

function card(item: Item) {
  const row = document.createElement('div');
  row.className = 'card';
  row.innerHTML = `<button class="open"><span class="thumb" aria-hidden="true">▶<img loading="lazy" alt=""></span>
    <span class="details"><strong></strong><span class="track"><i></i></span><small></small></span>
    </button><span class="actions"></span>`;
  const image = row.querySelector('img')!;
  image.onerror = () => { image.hidden = true; };
  image.src = `https://i.ytimg.com/vi/${encodeURIComponent(item.videoId)}/mqdefault.jpg`;
  const open = row.querySelector('button')!;
  const meta = row.querySelector('small')!;
  const bar = row.querySelector('i')!;
  const actions = row.querySelector('.actions')!;
  async function act(type: CardAction, button: HTMLButtonElement) {
    button.disabled = true;
    showFeedback(feedback);
    try {
      if (await runAction(type, item, send) === 'close') window.close();
      else await refreshCenter();
    } catch (error) {
      showFeedback(feedback, error instanceof Error ? error.message : '操作失败，请重试。');
    } finally {
      button.disabled = false;
    }
  }
  open.onclick = () => void act('OPEN_VIDEO_TAB', open);
  function action(type: CardAction, text: string, label = text) {
    const button = document.createElement('button');
    button.className = type === 'DELETE_CACHED_TRACK' ? 'action delete' : 'action';
    button.textContent = text;
    button.title = label;
    button.setAttribute('aria-label', label);
    button.onclick = event => {
      event.stopPropagation();
      void act(type, button);
    };
    actions.append(button);
  }
  if (!('status' in item)) action('DELETE_CACHED_TRACK', '', '删除本地字幕');
  else if (item.status === 'failed') {
    row.classList.add('failed');
    action('RETRY_TASK', '重试');
    action('REMOVE_TASK', '移除');
  } else action('CANCEL_TRANSLATION', '✕', '取消精翻');

  function update(current: Item) {
    open.title = current.title || `YouTube 视频 (${current.videoId})`;
    row.querySelector('strong')!.textContent = open.title;
    bar.parentElement!.hidden = !('status' in current) || current.status === 'failed';
    if ('status' in current) {
      bar.style.width = current.progressPercent + '%';
      meta.textContent = taskStatus(current);
    } else {
      meta.textContent = [current.author, relativeTime(lastSeen(current)), current.cueCount + ' 句'].filter(Boolean).join(' · ');
    }
    meta.title = meta.textContent;
  }
  return { row, update };
}

// 复用节点，进度变化时保留焦点、缩略图和进度条过渡。
function list(container: HTMLElement) {
  const cards = new Map<string, ReturnType<typeof card>>();
  return (items: Item[]) => {
    const keys = new Set<string>();
    items.forEach((item, index) => {
      const key = item.id + ('status' in item && item.status === 'failed' ? ':failed' : '');
      keys.add(key);
      const entry = cards.get(key) ?? card(item);
      cards.set(key, entry);
      entry.update(item);
      if (container.children[index] !== entry.row) container.insertBefore(entry.row, container.children[index] ?? null);
    });
    for (const [key, entry] of cards) {
      if (keys.has(key)) continue;
      entry.row.remove();
      cards.delete(key);
    }
  };
}
const drawActive = list(active);
const drawCompleted = list(completed);
let previous: TaskItem[] = [];
function showTasks(tasks: TaskItem[]) {
  previous = tasks;
  const count = tasks.filter(t => t.status !== 'failed').length;
  badge.hidden = count === 0;
  badge.textContent = String(count);
  active.parentElement!.hidden = !tasks.length;
  drawActive(tasks);
}

let revision = 0;
let pendingTasks: TaskItem[] | undefined;
let loadingCenter = false;
async function refreshCenter(latest?: TaskItem[]) {
  const version = ++revision;
  pendingTasks = latest;
  loadingCenter = true;
  try {
    const result = await send<{ tasks: TaskItem[]; completed: CompletedTrackSummary[] }>({ type: 'GET_TASK_CENTER' });
    if (version !== revision) return;
    const finished = previous.filter(old => old.status === 'running'
      && !result.tasks.some(t => t.id === old.id)
      && result.completed.some(t => t.id === old.id && t.completedAt >= old.createdAt));
    if (finished.length) {
      drawActive(previous.map(t => finished.includes(t) ? { ...t, progressPercent: 100, notice: '精翻完成 · 100%' } : t));
      await new Promise(resolve => setTimeout(resolve, 320));
      if (version !== revision) return;
    }
    showTasks(pendingTasks ?? result.tasks);
    drawCompleted(result.completed.sort((a, b) => lastSeen(b) - lastSeen(a)));
    document.getElementById('empty')!.hidden = !!result.completed.length;
    cacheCount.textContent = `本地字幕缓存：${result.completed.length} 条视频`;
  } catch (error) {
    if (version === revision) showFeedback(feedback, error instanceof Error ? error.message : '读取任务失败。');
  } finally {
    if (version === revision) {
      loadingCenter = false;
      pendingTasks = undefined;
    }
  }
}

void restoreSettings();
if (runtime) {
  chromeApi.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    let reload = !!(changes[CACHE_CHANGED_KEY] || changes[CACHE_CLEARED_KEY]);
    let latest: TaskItem[] | undefined;
    if (changes[TASK_CENTER_STORAGE_KEY]) {
      const tasks = (changes[TASK_CENTER_STORAGE_KEY].newValue ?? []) as TaskItem[];
      reload ||= (pendingTasks ?? previous).some(old => !tasks.some(t => t.id === old.id));
      latest = tasks;
      if (loadingCenter) pendingTasks = tasks;
      else if (!reload) showTasks(tasks);
    }
    if (reload) void refreshCenter(latest);
  });
  clearButton.disabled = true;
  cacheCount.textContent = '本地字幕缓存：读取中…';
  void refreshCenter().finally(() => { clearButton.disabled = false; });
}
