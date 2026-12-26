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

export function startDevReload(hasActiveJobs: () => boolean) {
  if ('update_url' in chrome.runtime.getManifest()) return;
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

  void readBuildId(url).then(initialBuildId => {
    if (!initialBuildId) return;
    timer = setInterval(async () => {
      if (pendingReload) return checkPendingReload();
      if (reading) return;
      reading = true;
      const buildId = await readBuildId(url);
      reading = false;
      if (buildId && buildId !== initialBuildId) {
        pendingReload = true;
        checkPendingReload();
      }
    }, 2000);
  });
  return checkPendingReload;
}
