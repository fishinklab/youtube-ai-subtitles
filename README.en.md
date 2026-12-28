# youtube-ai-subtitles

![YouTube AI Subtitles demo](./docs/screenshots/demo-translate.gif)

A zero-backend Chrome extension (Manifest V3) that turns YouTube auto-captions into word-level synced bilingual subtitles with your own Gemini API key. Manual trigger only.

[简体中文](README.md) | English

## Quick Start

```bash
git clone https://github.com/fishinklab/youtube-ai-subtitles.git
cd youtube-ai-subtitles
npm install
npm run build:release
```

1. Open `chrome://extensions`, enable Developer mode, click Load unpacked, and select `dist/`.
2. Open the extension popup, paste your Gemini API key in Settings, and click Test Connection.
3. Refresh YouTube, open any video with captions, and click `✦ AI 精翻` (or press `Alt+T`).

## Requirements

- Chrome or Chromium 111+
- Node.js 20.19+ (v20) or 22.12+ (for local build)
- A Google Gemini API key from [Google AI Studio](https://aistudio.google.com/api-keys)
  - Free tier works on eligible projects and models (see [Gemini API Rate Limits](https://ai.google.dev/gemini-api/docs/rate-limits)).
  - Eligible Google AI Pro / Ultra subscribers can also claim monthly Google Cloud and Gemini API credits via [Google Developer Program Benefits](https://developers.google.com/profile/help/benefits) and link Cloud Billing in AI Studio.

## Features

### Word-Level JSON3 Sync (~12 ms Avg Offset)

YouTube often requests translated caption URLs containing `tlang=...`, while plain fallback requests can return empty `HTTP 200` bodies. The `MAIN`-world bridge keeps the player's native auth parameters and strips `tlang` to recover the original English word-level `json3` track, with `srv3` / XML and modern `get_panel` millisecond sync-table fallbacks.

Subtitles render through `requestVideoFrameCallback` (`metadata.mediaTime`) with RAF fallback, handling pause/resume, `1x` to `2x` playback speed, and scrubbing cleanly. Per-cue content alignment checks catch translation drift even when cue IDs stay sequential.

Measured on a real 155 s English video across 71 cue transitions: 12 ms average offset, 161 ms max offset, and 0 cues over 400 ms against native English CC.

### Netflix-Style Single-Line Phrasing

Real inter-word silence gaps longer than 300 ms are passed to Gemini as `pauseBeforeMs` together with five phrasing rules: keep semantic chunks intact, aim for 12 to 18 Chinese characters per single line, trim spoken fillers (`um`, `uh`, `you know`), follow natural Chinese clause order, and drop redundant trailing commas and periods while keeping `?` and `!`.

Post-processing splits long cues only at strong punctuation, conjunctions, or real pauses without leaving dangling particles, and merges short orphan tails under 5 characters and 1.2 s without crossing long silences.

### Compact `{i,z}` Protocol and 3-Way Concurrency (~5.9x Faster)

Instead of asking the model to echo the full English transcript back, the extension streams only `{ i, z }` (`anchor id` and Chinese line) via `streamGenerateContent?alt=sse`, while English lines reuse the lightly normalized word-level source track.

The chunker sends a 1.5-minute playhead-first chunk first, then streams remaining 3 to 4 minute chunks with 2 to 3 sentences of read-only overlap context at 3-way controlled concurrency.

In a 15-minute synthetic benchmark (450 cues, fixed simulated SSE throughput): output characters drop by 69.1% (`34,438` to `10,635`), output tokens drop by 58.1% (`10,805` to `4,525`, `o200k_base`), mid-video playhead latency drops from 9.23 s to 0.31 s, and full-video time drops from 17.25 s to 2.90 s (~5.9x faster).

### Background Queue, Rate-Limit Backoff, and Local Cache

- Translation runs in the MV3 Service Worker queue with active heartbeats and `chrome.storage.local` progress snapshots. You can close the video tab immediately after clicking translate, track progress in the popup, cancel any job via `AbortController`, or re-open the video to re-attach mid-stream.
- Completed tracks are cached locally in IndexedDB (500-video LRU). Clicking a finished video in the popup opens or focuses the tab with instant cached bilingual subtitles and 0 new API calls. Standard `.srt` export is available in bilingual, Chinese-only, and English-only modes.
- Raw Google `error.message` details are sanitized (never leaking API keys) so `limit: 0`, daily RPD limits, and transient RPM limits are easy to tell apart. On HTTP 429 or 503, concurrency drops to 1, honoring official `RetryInfo.retryDelay` / `Retry-After` headers or exponential backoff, with automatic fallback to another available model from `/v1beta/models` if congestion persists.

### Frameless Transparency, Adaptive Scaling, and Drag-to-Position

Background opacity defaults to `0%` with fine outline shadows so subtitles stay legible on both dark scenes and pure-white slides. Quick presets (`0%` / `45%` / `75%`) and a `0%` to `95%` slider live inside the player popover, and `ResizeObserver` scales font sizes proportionally across miniplayer, default, theater, and fullscreen sizes. Playback stays completely frameless by default; hover over the subtitles to drag their vertical position freely (handy when a video has burned-in captions), and click the top-right reset icon to snap back to the standard 5% bottom margin while persisting your relative height across window sizes and fullscreen.

![Dark scene popover and transparent subtitles](./docs/screenshots/player-dark-transparent.png)

![Light code slide subtitle legibility](./docs/screenshots/player-light-legibility.png)

![Popup background task center](./docs/screenshots/popup-task-center.png)

### Permissions and Data Flow

- Direct browser-to-Google requests: all translation calls go straight from the extension Service Worker to `https://generativelanguage.googleapis.com` via the `x-goog-api-key` header. Zero intermediary servers and zero telemetry.
- Local-only storage: your API key stays in `chrome.storage.local` (never `storage.sync`), and cached subtitles stay in local IndexedDB.
- Minimal permissions: `storage` plus `host_permissions` for `https://www.youtube.com/*` and `https://generativelanguage.googleapis.com/*` only. No `<all_urls>` or `tabs` permission.

See [SECURITY.md](./SECURITY.md) for security reporting and [CONTRIBUTING.md](./CONTRIBUTING.md) for local development scripts (`npm run typecheck`, `npm test`, `npm run build`).

## FAQ

<details>
<summary>Does it automatically translate every YouTube video I open?</summary>

No. The extension stays completely silent when you browse YouTube and sends zero requests until you click `✦ AI 精翻` or press `Alt+T`. If a video already exists in your local IndexedDB cache, cached subtitles load directly with zero API cost.
</details>

<details>
<summary>What happens if I close the YouTube tab right after clicking translate?</summary>

Nothing breaks. Translation runs inside the MV3 Service Worker queue, not inside the page script. You can track live progress in the extension popup and click the completed card later to jump back with cached subtitles ready.
</details>

<details>
<summary>Why do I see HTTP 429 with limit: 0 when testing connection?</summary>

`limit: 0` usually means the Google Cloud project behind your API key is not linked to an active billing profile, or the selected model (such as `gemini-4-neon`) is paid-tier only. Check your project tier in [Google AI Studio Rate Limits](https://aistudio.google.com/rate-limit) or click Test Connection to let the extension pick an available model automatically.
</details>

<details>
<summary>Can it translate videos that have no native YouTube captions at all?</summary>

Not in the current version. To keep the extension zero-backend and avoid external audio downloads, it relies on YouTube's manual captions, auto-generated captions, or transcript panel. Videos with no captions show a disabled notice without spending API quota.
</details>

<details>
<summary>What is the difference between npm run build and npm run build:release?</summary>

`npm run build` is for local development and includes an unpacked hot-reload helper (`dist/build-meta.json`). `npm run build:release` strips all development hot-reload code and metadata to produce a clean release bundle.
</details>

<details>
<summary>Where is my Gemini API key stored?</summary>

Only in your browser's local `chrome.storage.local`. It is never synced to cloud storage, never put into URL query strings, and never sent to any third-party server.
</details>

## License

Released under the [MIT License](./LICENSE).
