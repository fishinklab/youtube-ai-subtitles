import { isRecord } from './json3-parser';
import type { ModelOption, UserSettings } from './types';

export const FLASH_MODEL = 'gemini-3.8-flash';
export const NEON_MODEL = 'gemini-4-neon';

export const DEFAULT_SETTINGS: Readonly<UserSettings> = Object.freeze({
  model: FLASH_MODEL,
  customModel: '',
  mode: 'bilingual',
  fontScale: 1,
  bottomOffsetRatio: 0,
  backgroundOpacity: 0,
  chineseFirst: true,
  apiKey: '',
});

export function resolveGeminiModel({ model, customModel }: Pick<UserSettings, 'model' | 'customModel'>): string {
  return customModel?.trim() || model.trim() || DEFAULT_SETTINGS.model;
}

type SettingsStorage = Pick<chrome.storage.StorageArea, 'get' | 'set'>;
let memorySettings: Partial<UserSettings> = {};

export function normalizeFontScale(scale: number): number {
  return Math.min(1.5, Math.max(0.75, Math.round(scale * 20) / 20));
}

export function normalizeBottomOffset(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(-0.03, Math.min(0.78, value)) : 0;
}

type Style = Pick<UserSettings, 'fontScale' | 'backgroundOpacity'>;

// 内容脚本只传字幕偏好，避免读取其他配置。用 null 区分未设置倍率与用户主动选择 100%。
export async function loadWithStyleMigration<T extends Style>(
  defaults: T, storage: SettingsStorage = chrome.storage.local,
): Promise<T> {
  const { fontSize, styleVersion, ...stored } = await storage.get({
    ...defaults, fontScale: null, fontSize: null, styleVersion: 0,
  });
  const legacy = typeof styleVersion !== 'number' || styleVersion < 2;
  const scale = stored.fontScale ?? (legacy && typeof fontSize === 'number' && Number.isFinite(fontSize) ? fontSize / 19 : defaults.fontScale);
  const fontScale = typeof scale === 'number' && Number.isFinite(scale) ? normalizeFontScale(scale) : defaults.fontScale;
  const opacity = stored.backgroundOpacity;
  const backgroundOpacity = typeof opacity === 'number' && Number.isFinite(opacity) && !(legacy && opacity === 0.8)
    ? Math.min(0.95, Math.max(0, opacity)) : defaults.backgroundOpacity;
  if (legacy) {
    await storage.set({ styleVersion: 2, fontScale, backgroundOpacity });
  }
  return { ...defaults, ...stored, fontScale, backgroundOpacity, bottomOffsetRatio: normalizeBottomOffset(stored.bottomOffsetRatio) };
}

export async function loadSettings(
  storage: SettingsStorage | undefined = globalThis.chrome?.storage?.local,
): Promise<UserSettings> {
  const settings = storage ? { ...await loadWithStyleMigration(DEFAULT_SETTINGS, storage) }
    : { ...DEFAULT_SETTINGS, ...memorySettings };
  if (settings.model.trim() === 'gemini-2.5-flash') settings.model = FLASH_MODEL;
  if (settings.model.trim() === 'gemini-2.5-pro') settings.model = NEON_MODEL;
  return settings;
}

export async function saveSettings(
  updates: Partial<UserSettings>,
  storage: SettingsStorage | undefined = globalThis.chrome?.storage?.local,
): Promise<void> {
  const values = Object.fromEntries(
    Object.entries(updates).filter(([key, value]) => Object.hasOwn(DEFAULT_SETTINGS, key) && value !== undefined),
  );
  if (storage) {
    await storage.set(values);
  } else {
    memorySettings = { ...memorySettings, ...values };
  }
}

async function apiKeyFingerprint(apiKey: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(apiKey.trim()));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function loadAvailableModels(
  apiKey: string, storage: SettingsStorage | undefined = globalThis.chrome?.storage?.local,
): Promise<ModelOption[]> {
  const stored = (await storage?.get('availableModels'))?.availableModels;
  if (!isRecord(stored) || !Array.isArray(stored.models)
    || stored.fingerprint !== await apiKeyFingerprint(apiKey)) return [];
  return stored.models.filter((model): model is ModelOption =>
    isRecord(model) && typeof model.id === 'string' && typeof model.displayName === 'string');
}

export async function saveAvailableModels(
  apiKey: string, models: ModelOption[], storage: SettingsStorage | undefined = globalThis.chrome?.storage?.local,
): Promise<void> {
  if (storage) await storage.set({ availableModels: { fingerprint: await apiKeyFingerprint(apiKey), models } });
}
