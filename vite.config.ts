import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const pathFromRoot = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const outDir = pathFromRoot('./dist');

const scripts = {
  popup: './src/popup/main.ts',
  injected: './src/injected/yt-bridge.ts',
  content: './src/content/index.ts',
  background: './src/background/index.ts',
} as const;

export default defineConfig(({ command, mode }) => {
  if (command === 'serve' || mode === 'test') {
    return {};
  }

  if (!Object.hasOwn(scripts, mode)) {
    throw new Error(`未知的扩展构建入口：${mode}`);
  }

  const popup = mode === 'popup';
  const release = process.env.RELEASE_BUILD === '1';
  const buildId = mode === 'background' && !release ? randomUUID() : undefined;
  return {
    define: {
      'process.env.RELEASE_BUILD': JSON.stringify(release ? '1' : '0'),
      ...(buildId ? { __DEV_BUILD_ID__: JSON.stringify(buildId) } : {}),
    },
    publicDir: false,
    build: {
      outDir,
      emptyOutDir: false,
      target: 'chrome111',
      lib: {
        entry: pathFromRoot(scripts[mode as keyof typeof scripts]),
        name: 'YouTubeAiSubtitles',
        formats: ['iife'],
        fileName: () => popup ? 'popup/main.js' : `${mode}.js`,
        cssFileName: 'popup/style',
      },
    },
    plugins: popup ? [{
      name: 'mv3-static-assets',
      generateBundle() {
        // 经典脚本允许从 file:// 直接预览，无需启动本地服务。
        this.emitFile({
          type: 'asset',
          fileName: 'popup/index.html',
          source: readFileSync(pathFromRoot('./src/popup/index.html')),
        });
        const files = ['manifest.json', ...[16, 32, 48, 128].map((size) => `icons/${size}.png`)];
        for (const fileName of files) {
          this.emitFile({ type: 'asset', fileName, source: readFileSync(pathFromRoot(`./${fileName}`)) });
        }
      },
    }] : mode === 'background' ? [{
      name: 'mv3-build-meta',
      writeBundle() {
        // 后台是最后一个入口，所有脚本落盘后才发布新版本号。
        const meta = pathFromRoot('./dist/build-meta.json');
        if (release) {
          // dist 增量构建，移走上一次开发构建留下的标记。
          if (existsSync(meta)) {
            mkdirSync(pathFromRoot('./node_modules/.vite'), { recursive: true });
            renameSync(meta, pathFromRoot('./node_modules/.vite/last-dev-build-meta.json'));
          }
          return;
        }
        writeFileSync(meta + '.tmp', JSON.stringify({ buildId, devReload: true }));
        renameSync(meta + '.tmp', meta);
      },
    }] : [],
  };
});
