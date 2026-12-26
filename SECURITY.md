# Security & Privacy Policy

## Security Model

- **Direct API calls only**: Requests are sent directly from the extension's Manifest V3 Service Worker to `https://generativelanguage.googleapis.com` using the user's own Gemini API key in the `x-goog-api-key` HTTP header (never embedded in query strings).
- **Local storage only**: API keys are stored in `chrome.storage.local` (not `chrome.storage.sync`), and cached subtitles are stored locally in IndexedDB. No telemetry, analytics, or third-party proxy servers are used.
- **Error sanitization**: Raw API error messages displayed to users are sanitized to strip any API key pattern before rendering.
- **Release hygiene**: `npm run build:release` excludes development hot-reload modules and metadata files.

## Reporting a Vulnerability

If you discover a security or privacy issue (such as credential leakage, unsafe DOM injection, or permission misuse):

1. Please **do not** open a public issue with exploit details or sensitive logs.
2. Report it privately via GitHub Security Advisories on this repository once published, or contact the maintainer (`imfishink`).
3. Include minimal reproduction steps and affected versions; we will investigate and address confirmed issues promptly.
