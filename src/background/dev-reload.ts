async function readBuildId(url: string): Promise<string | undefined> {
  try {
    const response = await fetch(url, { cache: 'no-store' });
    if (!response.ok) return;
    const meta = await response.json();
    if (meta?.devReload === true && typeof meta.buildId === 'string' && meta.buildId.trim()) {
      return meta.buildId;
    }
  } catch {
    // 构建切换时文件可能短暂不可读，保留原基线。
  }
}

declare const __DEV_BUILD_ID__: string;

export function startDevReload(hasActiveJobs: () => boolean, builtId?: string) {
  if ('update_url' in chrome.runtime.getManifest()) return;
  // 休眠期间磁盘可能已更新，基线必须来自当前运行的脚本。
  const baseline = builtId ?? __DEV_BUILD_ID__;
  const url = chrome.runtime.getURL('build-meta.json');
  let timer: ReturnType<typeof setInterval> | undefined;
  let pendingReload = false;
  let reading = false;

  function checkPendingReload() {
    if (!pendingReload || hasActiveJobs()) return;
    pendingReload = false;
    clearInterval(timer);
    chrome.runtime.reload();
  }

  async function checkNow() {
    if (pendingReload) return checkPendingReload();
    if (reading) return;
    reading = true;
    const buildId = await readBuildId(url);
    reading = false;
    if (buildId && buildId !== baseline) {
      pendingReload = true;
      checkPendingReload();
    }
  }

  timer = setInterval(checkNow, 2000);
  void checkNow();
  return checkPendingReload;
}
