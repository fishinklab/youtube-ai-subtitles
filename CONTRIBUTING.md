# Contributing

Thanks for your interest in contributing to YouTube AI Subtitles.

## Development Workflow

1. Requires Node.js `20.19+` (v20) or `22.12+`.
2. Install dependencies and verify the baseline:
   ```bash
   npm ci
   npm run typecheck
   npm test
   npm run build:release
   ```
3. Load `dist/` via `chrome://extensions` → **Developer mode** → **Load unpacked**.
   - During active local development, `npm run build` enables silent unpacked dev hot-reload (`dist/build-meta.json`).
   - Always test `npm run build:release` before opening a PR to verify no dev-only code leaks into the release bundle.

## Guidelines

- **Zero backend & minimal permissions**: Keep the extension fully client-side and do not add broad browser permissions (`tabs`, `<all_urls>`, etc.) unless strictly necessary and discussed first.
- **No silent auto-translation**: Keep manual triggering as the default behavior so users never incur unexpected API costs.
- **Tests required**: Add or update Vitest unit tests under `tests/` for parsing, chunking, alignment, rate-limit handling, or UI state changes.
- **Privacy**: Never commit real API keys, personal cookies, account details, or private URLs in tests, fixtures, or screenshots.
