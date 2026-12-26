# youtube-ai-subtitles

[English](./README.md) | 简体中文

一个零后端的 Chrome 扩展（Manifest V3）：用你自己的 Gemini API Key，把 YouTube 稀碎的自动字幕变成词级毫秒同步、单行断句舒服的双语精翻字幕。默认完全静默，只有手动点击精翻才会发请求扣额度。

![暗色画面全透明双语字幕](./docs/screenshots/player-dark-transparent.png)

## 3 步快速安装

需要 Node.js 20.19+（20 系列）或 22.12+，以及 Chrome / Chromium 111+。

### 1. 构建并加载到 Chrome

```bash
git clone https://github.com/imfishink/youtube-ai-subtitles.git
cd youtube-ai-subtitles
npm install
npm run build:release
```

1. 打开 `chrome://extensions`，打开右上角开发者模式。
2. 点击加载已解压的扩展程序，选中刚刚生成的 `dist/` 目录。
3. 刷新已经打开的 YouTube 标签页。

`npm run build:release` 会自动剔除本地开发用的热重载代码和构建元文件，产出干净的发布包。

### 2. 填入你的 Gemini API Key

1. 前往 [Google AI Studio](https://aistudio.google.com/api-keys) 创建并复制一个 API Key。
   - 免费层可在符合条件的项目与模型下直接使用，限额见 [Gemini API Rate Limits](https://ai.google.dev/gemini-api/docs/rate-limits)。
   - 合资格的 Google AI Pro / Ultra 会员也可以通过 [Google Developer Program 福利页](https://developers.google.com/profile/help/benefits) 领取每月 Cloud 与 Gemini API 抵扣额度，并在 AI Studio 绑定到对应项目计费。
2. 点开浏览器右上角插件弹窗，切到设置页，粘贴 Key 后点测试连接。
   - 预设默认为 `gemini-3.8-flash`（快速）和 `gemini-4-neon`（深度），同时支持填写自定义模型 ID。
   - 测试连接会拉取当前项目的 `/v1beta/models` 列表；若所选模型在当前项目不可用，会自动匹配并切换至可用模型。

### 3. 在 YouTube 使用

打开任意自带字幕的 YouTube 视频，点播放器右下角的 `✦ AI 精翻`（或按 `Alt+T`）即可开始。点完可以直接切走或关掉当前视频页，在弹窗里看后台实时进度；翻完后点一下已完成卡片，直接跳回页面并秒开本地缓存的双语字幕。

## 核心工程机制

### 词级 JSON3 毫秒同步（实测平均偏差 12 ms）

YouTube 播放器在开启机翻时常请求带 `tlang=...` 的字幕地址，而外部直接拉取基础地址又容易收到 200 空体。插件在页面 `MAIN` 世界拦截播放器原生字幕请求，保留原有鉴权参数并去掉 `tlang`，直接恢复原始英文词级毫秒 `json3` 轨，同时兼容 `srv3` / XML 和现代 `get_panel` 毫秒同步表兜底。渲染层使用 `requestVideoFrameCallback`（`metadata.mediaTime`）按帧对齐，并加上逐条内容校验防止模型编号连续但译文错位。

在一条 155 秒的真实英文视频上实测全片 71 次换句：相对原生英文 CC 平均偏差 12 ms，最大偏差 161 ms，没有超过 400 ms 的条目。

### Netflix 级单行短句断句

词间超过 300 ms 的真实停顿会作为 `pauseBeforeMs` 传给模型，并配合五条断句约束：按完整意群断句、中文单行控制在 12–18 字、精炼 `um / uh / you know` 等口水词、按中文自然语序组织、句尾去掉多余的逗号和句号（保留问号和感叹号）。后处理只在强标点、从句连词和真实语音停顿处切分，不在中文的/了/把/在/以及/和或英文虚词后悬空切断，并自动合并少于 5 字且短于 1.2 秒的孤儿碎尾（不跨长静音）。

### 极简 `{i,z}` 协议与播放点优先 3 路并发（基准提速约 5.9 倍）

既然每条输入锚点已经锁定，不再让模型把整片英文原样抄写一遍：通过 `streamGenerateContent?alt=sse` 只流式输出极简的 `{ i, z }`（锚点编号与中文译文），英文行直接复用轻量规整后的原词轨。分段器先围绕当前播放位置切出 1.5 分钟首屏块快速出字，其余按 3–4 分钟分块、携带前后 2–3 句只读上下文重叠，以 3 路受控并发跑完。

在 15 分钟 450 句的合成基准测试中（同等模拟 SSE 吞吐）：输出字符减少 69.1%（`34,438` 降至 `10,635`），Token 减少 58.1%（`10,805` 降至 `4,525`，按 `o200k_base` 计数），第 8 分钟中途点击首句耗时由 9.23 秒降至 0.31 秒，整片完成耗时由 17.25 秒降至 2.90 秒（约 5.9 倍）。

### 限流退避与关页后台续跑

- 报错时脱敏保留 Google 原始 `error.message`（绝不泄露 Key），一眼分清 `limit: 0` 未绑计费、日配额 RPD 耗尽还是临时 RPM 限流。
- 遇到 HTTP 429 或 503 时，自动将并发降为 1，按官方 `RetryInfo.retryDelay` / `Retry-After` 或指数退避重试；主模型持续拥堵时自动从账号可用目录切换备选模型。单块最终失败仅保留该块原文，不把整条视频清零。
- 精翻任务跑在 MV3 Service Worker 队列中，带活跃期心跳保活、`chrome.storage.local` 进度快照、`AbortController` 即时取消、切回页面自动认领（`ATTACH_TRANSLATION`）、本机 IndexedDB 500 条 LRU 缓存与一键导出 `.srt`。

### 0% 全透明无框与自适应字号

默认背景透明度为 0%，去掉厚卡片和毛玻璃遮挡，靠细黑轮廓与双层柔影保证在纯白 PPT 或代码画面上依然清晰；浮层提供 0% / 45% / 75% 三档快捷底色与滑块微调。`ResizeObserver` 按播放器宽高自动缩放字号（`min(宽 × 2.5%, 高 × 4.5%) × 用户倍率`），在迷你窗、默认窗、剧场和全屏下保持合适比例。

| 纯白代码画面可读性（0% 无底） | Popup 后台任务中心 |
|---|---|
| ![纯白画面字幕可读性](./docs/screenshots/player-light-legibility.png) | ![Popup 任务中心](./docs/screenshots/popup-task-center.png) |

## 权限与 API Key 数据去向

- **直连官方接口**：所有翻译请求均从本地扩展 Service Worker 通过 `x-goog-api-key` 请求头直连 `https://generativelanguage.googleapis.com`，没有中转服务器，没有统计埋点。
- **纯本地存储**：API Key 仅保存在本机 `chrome.storage.local`（不写入 `storage.sync`），精翻字幕缓存保存在本机 IndexedDB。
- **最小化权限**：
  - `storage`：保存本机偏好设置与后台任务快照。
  - `host_permissions`：仅包含 `https://www.youtube.com/*` 与 `https://generativelanguage.googleapis.com/*`，不申请 `<all_urls>` 或 `tabs` 权限。

安全问题反馈见 [SECURITY.md](./SECURITY.md)。

## 本地开发

```bash
npm ci                # 按锁文件安装依赖
npm run typecheck     # TypeScript 类型检查
npm test              # 运行全部 261 项单元测试
npm run build         # 开发构建（含本地未打包静默热重载）
npm run build:release # 干净发布构建（剔除开发热重载）
```

仓库地址：[https://github.com/imfishink/youtube-ai-subtitles](https://github.com/imfishink/youtube-ai-subtitles)  
参与贡献：[CONTRIBUTING.md](./CONTRIBUTING.md) · 开源协议：[MIT](./LICENSE)
