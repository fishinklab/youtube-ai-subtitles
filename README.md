# youtube-ai-subtitles

English | [简体中文](./README.zh-CN.md)

A zero-backend Chrome extension (Manifest V3) that turns YouTube captions into word-level synced bilingual subtitles using your own Gemini API key. Manual trigger only: opening a video sends zero requests until you click translate.

![Dark scene frameless transparent bilingual subtitles](./docs/screenshots/player-dark-transparent.png)

## Quick Start (3 Steps)

Requires Node.js 20.19+ (v20) or 22.12+, and Chrome / Chromium 111+.

### 1. Build and Load Unpacked

```bash
git clone https://github.com/imfishink/youtube-ai-subtitles.git
cd youtube-ai-subtitles
npm install
npm run build:release
```

1. Open `chrome://extensions` and turn on Developer mode.
2. Click Load unpacked and select the generated `dist/` folder.
3. Refresh any open YouTube tabs.

`npm run build:release` strips local development hot-reload code and build metadata, leaving a clean extension bundle.

### 2. Add Your Gemini API Key

1. Create a key in [Google AI Studio](https://aistudio.google.com/api-keys).
   - Free tier works on eligible models and projects (see [Gemini API Rate Limits](https://ai.google.dev/gemini-api/docs/rate-limits)).
   - Eligible Google AI Pro / Ultra subscribers can also claim monthly Cloud & Gemini API credits via [Google Developer Program Benefits](https://developers.google.com/profile/help/benefits) and attach them to Cloud Billing in AI Studio.
2. Open the extension popup, go to Settings, paste your key, and click Test Connection.
   - Presets default to `gemini-3.8-flash` (fast) and `gemini-4-neon` (deep), with custom model ID support.
   - Connection testing checks `GET /v1beta/models` and automatically switches to an available model if the selected preset is unavailable on your project.

### 3. Translate on YouTube

Open any YouTube video with captions and click `✦ AI 精翻` in the bottom-right player bar (or press `Alt+T`). You can switch tabs or close the video right away, track live progress in the popup, and click any completed video to jump back with cached subtitles.

## How It Works

### Word-Level JSON3 Sync (~12 ms Avg Offset)

YouTube players often request translated caption tracks with `tlang=...`, while unauthenticated fallback fetches can return empty bodies. The `MAIN`-world bridge preserves the player's native caption request parameters and strips `tlang` to recover the original English word-level `json3` track, with `srv3` / XML and modern `get_panel` millisecond sync-table fallbacks. Subtitles render via `requestVideoFrameCallback` (`metadata.mediaTime`) with per-cue content alignment checks.

Measured on a real 155 s English video across 71 cue transitions: 12 ms average offset, 161 ms max offset, and 0 cues over 400 ms against native English CC.

### Netflix-Style Single-Line Phrasing

Inter-word silence gaps longer than 300 ms are passed to the model as `pauseBeforeMs` alongside five phrasing rules: keep semantic chunks intact, aim for 12–18 Chinese characters per single line, trim spoken fillers (`um`, `uh`, `you know`), follow natural Chinese clause order, and drop redundant trailing commas and periods while keeping `?` and `!`. Post-processing splits long lines only at strong punctuation, conjunctions, or real pauses without leaving dangling particles, and merges short orphan tails under 5 characters and 1.2 s without crossing long silences.

### Compact `{i,z}` Output and 3-Way Concurrency (~5.9x Faster)

Rather than asking the model to echo the full English transcript back, the prompt streams only `{ i, z }` (`anchor id` and Chinese line) over `streamGenerateContent?alt=sse`, while English lines reuse the lightly normalized word-level source track. The chunker sends a 1.5-minute playhead-first chunk first, then streams remaining 3–4 minute chunks with 2–3 sentences of read-only overlap context at 3-way controlled concurrency.

In a 15-minute synthetic benchmark (450 cues, fixed simulated SSE throughput): output characters drop by 69.1% (`34,438` to `10,635`), output tokens drop by 58.1% (`10,805` to `4,525`, `o200k_base`), mid-video playhead cue latency drops from 9.23 s to 0.31 s, and full-video time drops from 17.25 s to 2.90 s (~5.9x faster).

### Rate-Limit Backoff and Background Queue

- Raw Google `error.message` details are sanitized (never exposing keys) and surfaced directly so you can tell `limit: 0`, daily RPD exhaustion, and transient RPM limits apart.
- On HTTP 429 or 503, concurrency drops to 1, honoring official `RetryInfo.retryDelay` / `Retry-After` headers or exponential backoff, and falling back to another available model from `/v1beta/models` if the primary model stays congested. Partial failures keep already-translated chunks playable instead of clearing the whole video.
- Jobs run in the MV3 Service Worker queue with active heartbeats, `chrome.storage.local` progress snapshots, `AbortController` cancellation, tab re-attach (`ATTACH_TRANSLATION`), IndexedDB caching (500-video LRU), and one-click `.srt` export.

### Frameless Transparency and Adaptive Scaling

Background opacity defaults to `0%` with fine outline shadows so text stays readable over pure-white slides and dark scenes alike, with quick presets (`0%` / `45%` / `75%`) and a `0%–95%` slider. `ResizeObserver` scales font sizes proportionally across miniplayer, default, theater, and fullscreen layouts (`min(width * 2.5%, height * 4.5%) * userScale`).

| Pure White Code Slide (0% Background) | Popup Background Task Center |
|---|---|
| ![Light scene subtitle legibility](./docs/screenshots/player-light-legibility.png) | ![Popup Task Center](./docs/screenshots/popup-task-center.png) |

## Permissions and Data Flow

- **Direct browser-to-Google requests**: Caption translation calls go straight from the extension Service Worker to `https://generativelanguage.googleapis.com` using the `x-goog-api-key` header. There is no proxy server and no telemetry.
- **Local storage only**: Your API key stays in `chrome.storage.local` (never `storage.sync`). Translated subtitle tracks stay locally in IndexedDB.
- **Minimal manifest permissions**:
  - `storage`: local settings and background task snapshots.
  - `host_permissions`: `https://www.youtube.com/*` and `https://generativelanguage.googleapis.com/*` only. No `<all_urls>` or `tabs` permission.

See [SECURITY.md](./SECURITY.md) for reporting security issues.

## Development

```bash
npm ci                # install lockfile dependencies
npm run typecheck     # TypeScript check
npm test              # run 261 Vitest unit tests
npm run build         # development build (enables unpacked hot-reload)
npm run build:release # clean release build (strips dev hot-reload)
```

Source code: [https://github.com/imfishink/youtube-ai-subtitles](https://github.com/imfishink/youtube-ai-subtitles)  
Contributions: [CONTRIBUTING.md](./CONTRIBUTING.md) · License: [MIT](./LICENSE)
