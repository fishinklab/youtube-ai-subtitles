import { TASK_CENTER_STORAGE_KEY, type TaskItem } from '../shared/types';

export function createBadge(action: typeof chrome.action) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let succeeded = false;
  const show = (text: string) => {
    if (text) {
      void action.setBadgeBackgroundColor({ color: '#0f766e' });
      void action.setBadgeTextColor?.({ color: '#ffffff' });
    }
    void action.setBadgeText({ text });
  };
  return (active: number, success: boolean) => {
    succeeded ||= success;
    if (active) {
      clearTimeout(timer);
      timer = undefined;
      show(String(active));
    } else if (succeeded) {
      succeeded = false;
      show('✓');
      timer = setTimeout(() => { timer = undefined; show(''); }, 6000);
    } else if (!timer) show('');
  };
}

export function createTaskPublisher(storage: chrome.storage.StorageArea, badge: ReturnType<typeof createBadge>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let latest: TaskItem[] = [];
  function flush() {
    clearTimeout(timer);
    timer = undefined;
    void storage.set({ [TASK_CENTER_STORAGE_KEY]: latest }).catch(() => {
      console.warn('未能保存后台翻译任务快照。');
    });
  }
  return (tasks: TaskItem[], immediate: boolean, success: boolean) => {
    latest = tasks;
    if (immediate) {
      flush();
      badge(tasks.filter(item => item.status !== 'failed').length, success);
    } else timer ??= setTimeout(flush, 400);
  };
}
