# youtube-ai-subtitles

![YouTube AI Subtitles 演示动图](./docs/screenshots/demo-translate.gif)

一个零后端的 Chrome 扩展（Manifest V3）：用你自己的 Gemini API Key，把 YouTube 稀碎的自动字幕变成词级毫秒同步、单行断句舒服的双语精翻字幕，默认静默，手动点击才触发。

简体中文 | [English](README.en.md)

## 最短安装路径

```bash
git clone https://github.com/fishinklab/youtube-ai-subtitles.git
cd youtube-ai-subtitles
npm install
npm run build:release
```

1. 打开 `chrome://extensions`，开启右上角开发者模式，点加载已解压的扩展程序并选中 `dist/`。
2. 点开插件弹窗，切到设置页粘贴 Gemini API Key，点测试连接。
3. 刷新 YouTube 页面，打开任意带字幕的视频，点播放器右下角的 `✦ AI 精翻`（或按 `Alt+T`）。

## 环境要求

- Chrome 或 Chromium 111+
- Node.js 20.19+（20 系列）或 22.12+（本地构建用）
- 一个自备的 Google Gemini API Key，可在 [Google AI Studio](https://aistudio.google.com/api-keys) 创建
  - 免费层可在符合条件的项目与模型下使用，限额以 [Gemini API Rate Limits](https://ai.google.dev/gemini-api/docs/rate-limits) 为准。
  - 合资格的 Google AI Pro / Ultra 会员也可通过 [Google Developer Program 福利页](https://developers.google.com/profile/help/benefits) 领取每月 Cloud 与 Gemini API 抵扣额度，并在 AI Studio 绑定到对应项目计费。

## 详细功能

### 词级 JSON3 毫秒同步（实测平均偏差 12 ms）

YouTube 播放器开着机翻时经常会请求带 `tlang=...` 的字幕地址，而外部直接抓基础地址又很容易拿到 200 空体。插件在页面 `MAIN` 世界拦截播放器原生字幕请求，保留原有鉴权参数并去掉 `tlang`，直接恢复原始英文词级毫秒 `json3` 轨，同时兼容 `srv3` / XML 与现代 `get_panel` 毫秒同步表兜底。

字幕层通过 `requestVideoFrameCallback`（`metadata.mediaTime`）按视频渲染帧同步，并带 RAF 回退，暂停恢复、`1x` 到 `2x` 倍速和拖动进度条都能紧跟画面；再叠一层逐条内容对齐校验，防止模型编号连续但译文串行。

在一条 155 秒的真实英文视频上实测全片 71 次换句：相对原生英文 CC 平均偏差 12 ms，最大偏差 161 ms，没有超过 400 ms 的条目。

### Netflix 级单行短句断句

词间超过 300 ms 的真实语音停顿会作为 `pauseBeforeMs` 传给模型，同时写入五条影视字幕断句约束：按完整意群断句、中文单行控制在 12 到 18 字、精炼 `um / uh / you know` 这类无意义口水词、按中文自然语序组织，并且句尾去掉多余的逗号和句号（只保留问号和感叹号）。

后处理只在强标点、从句连词和真实停顿处切分，不在中文的/了/把/在/以及/和或英文虚词后悬空切断，并自动把少于 5 字且短于 1.2 秒的孤儿碎尾并回合理邻句（不跨长静音）。

### 极简 `{i,z}` 协议与 3 路受控并发（基准提速约 5.9 倍）

既然每条输入锚点已经锁定，就不必让模型把整片英文原样再抄一遍。插件通过 `streamGenerateContent?alt=sse` 只流式吐出极简的 `{ i, z }`（锚点编号与中文译文），英文行直接复用轻量规整后的原词级字幕轨。

分段时会先围绕当前播放位置切出 1.5 分钟首屏块优先发出，其余部分按 3 到 4 分钟分块、附带前后 2 到 3 句只读上下文重叠，以 3 路受控并发跑完。

在 15 分钟 450 句的合成基准测试中（同等模拟 SSE 吞吐）：输出字符减少 69.1%（`34,438` 降至 `10,635`），Token 减少 58.1%（`10,805` 降至 `4,525`，按 `o200k_base` 计数），第 8 分钟中途点击的首句耗时从 9.23 秒降到 0.31 秒，整片耗时从 17.25 秒降到 2.90 秒（约 5.9 倍）。

### 关页后台续跑、限流退避与本地缓存

- 翻译任务跑在 MV3 Service Worker 队列里，活跃期带心跳保活并把进度持久化到 `chrome.storage.local`。点完精翻可以直接关掉当前 YouTube 标签页，在弹窗里看实时进度、随时通过 `AbortController` 取消任务，中途重新打开视频也能无缝认领正在跑的进度。
- 翻完的字幕自动存进本机 IndexedDB（上限 500 条 LRU）。在弹窗点击已翻译完的视频卡片，会直接切回或新开对应 YouTube 页面并 0 请求秒开双语字幕，浮层菜单里也支持一键导出双语、纯中文或仅英文的标准 `.srt`。
- 报错时脱敏保留 Google 原始 `error.message`（绝不泄露 Key），一眼看清是 `limit: 0` 未绑计费、日配额用完还是临时 RPM 限流。遇到 HTTP 429 或 503 时，自动将并发降为 1，按官方 `RetryInfo.retryDelay` / `Retry-After` 或指数退避重试；主模型持续拥堵时自动从账号 `/v1beta/models` 列表切换备选模型，单块失败也只保留该块原文而不清零整片。

### 0% 全透明无框、自适应字号与拖拽调位置

默认背景透明度是 0%，没有厚卡片和毛玻璃遮挡，靠细黑轮廓与双层柔影在暗色画面和纯白 PPT 代码页上都能看清；浮层里提供 0% / 45% / 75% 三档快捷底色和滑块微调。`ResizeObserver` 会按播放器宽高自动缩放字号，在迷你窗、默认窗、剧场模式和全屏下都保持顺眼比例。平时播放保持无框零打扰；遇到带片源硬字幕的视频时，鼠标移到字幕上可以直接上下拖拽调整高度，点右上角小图标一键恢复默认 5% 底部安全位，切换窗口和全屏时自动按比例记住位置。

![暗色画面全透明双语字幕与浮层菜单](./docs/screenshots/player-dark-transparent.png)

![纯白代码画面字幕可读性](./docs/screenshots/player-light-legibility.png)

![Popup 后台任务中心](./docs/screenshots/popup-task-center.png)

### 权限与数据去向

- 浏览器直连 Google 官方接口：所有翻译请求都从本地扩展 Service Worker 通过 `x-goog-api-key` 请求头直连 `https://generativelanguage.googleapis.com`，没有中转服务器，没有统计埋点。
- 纯本地存储：API Key 只存在本机 `chrome.storage.local`（不写入 `storage.sync`），字幕缓存只存在本机 IndexedDB。
- 最小化权限：清单只声明 `storage`，以及 `https://www.youtube.com/*` 与 `https://generativelanguage.googleapis.com/*` 两个域名，不申请 `<all_urls>` 或 `tabs` 权限。

安全问题反馈方式见 [SECURITY.md](./SECURITY.md)，本地开发与测试命令（`npm run typecheck`、`npm test`、`npm run build`）见 [CONTRIBUTING.md](./CONTRIBUTING.md)。

## FAQ

<details>
<summary>打开每个 YouTube 视频都会自动翻译、悄悄扣额度吗？</summary>

不会。平时刷 YouTube 插件完全静默，不发任何请求；只有你手动点 `✦ AI 精翻` 或按 `Alt+T` 才会开始翻译。已经翻过的视频会直接读本机 IndexedDB 缓存，不会重复扣费。
</details>

<details>
<summary>点完精翻之后关掉当前视频标签页，翻译会中断吗？</summary>

不会。翻译任务跑在后台 Service Worker 队列里，关掉当前页面也会继续跑完并自动存进缓存。点右上角插件图标就能看实时进度，翻完后点一下卡片直接跳回去看。
</details>

<details>
<summary>测试连接时报错 HTTP 429 并出现 limit: 0 怎么办？</summary>

`limit: 0` 通常代表这个 API Key 所属的 Google Cloud 项目还没有绑定计费账号，或者当前选中的模型（比如 `gemini-4-neon`）不支持免费层。可以打开 [Google AI Studio Rate Limits](https://aistudio.google.com/rate-limit) 确认项目档位，或者直接点一下测试连接让插件自动匹配可用模型。
</details>

<details>
<summary>完全没有原生字幕的视频能翻译吗？</summary>

当前版本还不支持。为了保持纯前端零后端、不折腾音频下载，插件只处理 YouTube 自带人工字幕、自动生成字幕或转写面板的视频。检测到没有原生字幕时会灰显提示，不会浪费 API 额度。
</details>

<details>
<summary>npm run build 和 npm run build:release 有什么区别？</summary>

`npm run build` 是本地开发模式，会写入 `dist/build-meta.json` 并启用未打包热重载；日常自用或打包分享请使用 `npm run build:release`，它会自动剔除所有开发热重载代码和元文件。
</details>

<details>
<summary>我的 Gemini API Key 会上传到别的地方吗？</summary>

不会。Key 只保存在你本机浏览器的 `chrome.storage.local` 中，不同步到云端，不拼在 URL 参数里，也只通过请求头直接发给 Google 官方 API。
</details>

## 开源许可

本项目基于 [MIT License](./LICENSE) 开源。
