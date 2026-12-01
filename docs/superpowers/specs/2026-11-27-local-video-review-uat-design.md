# Local Video Review UAT Design

**Date:** 2026-11-27  
**Status:** Approved for local implementation  
**Audience:** Hamhang content reviewers and editors

## Outcome

Build a functional, local-only video review UAT inspired by the observed Frame.io review workflow. It must use the real 1080p proxy already on this computer, support time-based review conversations, and persist review state across restarts. It is not a visual-only mockup and it is not a public deployment.

## Scope

### Included

- Play, pause, scrub, seek, volume, fullscreen, and picture-in-picture through the browser's real video element.
- A separate marker rail with one marker per unresolved review thread.
- Timecoded top-level comments, replies, and reversible resolve/reopen actions.
- Comment persistence in a local SQLite database.
- A Comments/Fields inspector with keyboard-accessible tabs.
- A desktop workbench and a mobile non-modal review drawer.
- Loading, empty, success, and error states.
- Local operator instructions and automated HTTP/API tests.

### Excluded

- Cloudflare Worker, Supabase, Frame.io, Google Drive, or any public deployment integration.
- Authentication, invitations, notifications, uploads, transcoding, or production access control.
- Copying real Frame.io comment bodies, reviewer identities, or linked URLs.
- Copying the large video into Git or the repository.
- Destructive comment deletion.

## Runtime Boundary

The UAT runs on Node.js 24.2 or later with built-in SQLite. It binds to `127.0.0.1` on port `8788` and serves only the review workbench, its API, and the configured media file. Existing Worker and Supabase application paths remain unchanged.

Default operator command:

```powershell
npm.cmd run dev:review -- "C:\Users\natta\Downloads\My Cloud ดราฟ 1.mp4"
```

The media file remains external. The default database is an ignored local artifact at `.wrangler/review-uat/comments.sqlite`.

## Architecture

### Local service

`tools/serve-review-uat.mjs` owns:

- CLI validation and loopback startup.
- Exact static-file routing for the workbench assets.
- Review metadata and comment APIs.
- SQLite schema, version-scoped data, and deterministic synthetic seed threads.
- RFC-style single byte-range responses for the media file.
- Host and same-origin validation for the local trust boundary.

The module exports a server factory so tests can start it on an ephemeral port with a temporary database and media fixture.

### Asset identity

The service derives an opaque review key from the resolved media path, byte size, and modification time. The path itself is never returned to the browser. Comments are scoped by that review key, so replacing or changing the media produces a clean review space without deleting prior data.

### Persistence model

Top-level threads contain:

- `id`: caller-generated UUID for idempotent retries.
- `assetKey`: server-owned scope.
- `atMs`: non-negative integer timecode in milliseconds.
- `body`: trimmed review text, 1–2,000 characters.
- `author`: trimmed display name, 1–80 characters.
- `resolved`: boolean.
- `createdAt`: server timestamp.
- `replies`: zero or more one-level replies.

Replies contain their own UUID, body, author, and timestamp and belong to one top-level thread. Submitting the same UUID and payload again returns the existing record; reusing a UUID with different content returns `409 Conflict`.

On first use of a new asset key, the CLI UAT seeds three clearly synthetic Thai review threads. Tests can disable seeding.

## HTTP Contract

### `GET /api/review`

Returns asset metadata plus nested threads sorted by `atMs`, then creation time. Asset metadata includes opaque key, filename, byte size, media URL, and last-modified timestamp. Runtime duration and dimensions are enriched by the browser after `loadedmetadata`.

### `POST /api/review/comments`

Creates a top-level thread from `{ assetKey, id, atMs, body, author }`. Valid responses are `201 Created` for a new thread or `200 OK` for an identical idempotent retry.

### `POST /api/review/comments/:threadId/replies`

Creates a one-level reply from `{ assetKey, id, body, author }`, with the same idempotency rules. A parent missing from the current asset returns `404`.

### `PATCH /api/review/comments/:threadId`

Accepts exactly `{ assetKey, resolved: boolean }`. It resolves or reopens a top-level thread and returns the updated thread.

### `GET|HEAD /api/review/media`

- Without `Range`: `200` with `Content-Length`, `Content-Type`, `Accept-Ranges: bytes`, and cache validators.
- With one valid closed, open-ended, or suffix range: `206` with correct `Content-Range` and length.
- With `If-Range`, only the current strong ETag enables range selection. Other validators select the full representation with `200`.
- With a malformed, multiple, or unsatisfiable range: `416` with `Content-Range: bytes */<size>`.
- `HEAD` mirrors the selected response headers and sends no body.

## Security and Failure Handling

- The listener binds only to `127.0.0.1`.
- Requests with an unexpected `Host` are rejected to reduce DNS-rebinding risk.
- Mutations require an `Origin` equal to the request origin; no CORS headers are sent.
- Every mutation includes the `assetKey` string from the review loaded by the tab. Before accessing SQLite for the request, the service compares it with the current asset key. A mismatch returns `409 asset_changed` and asks the reviewer to reload.
- JSON bodies have a small fixed upper bound and reject malformed JSON or unknown shapes.
- Static files use an exact allowlist; path traversal cannot select arbitrary files.
- User content is rendered with DOM `textContent`, never HTML interpolation.
- Media and database paths are never disclosed to the browser.
- Streams are destroyed when the client disconnects.
- API errors use a stable `{ error: { code, message } }` envelope.

## Experience Design

### Visual direction

- Genre: atmospheric technical workbench.
- Macrostructure: Workbench.
- Theme: Midnight.
- Navigation: minimal edge-aligned utility header.
- Enrichment: the real portrait video itself.
- Brand signal: one restrained Hamhang purple-magenta accent.
- No gradients, pure black, pure white, decorative glows, or fake browser chrome.

All page-owned colors and typography are locked in `review-uat/tokens.css` with OKLCH color tokens. The first CSS comment carries the Hallmark design stamp and pre-emit critique.

### Desktop

The viewport is a compact utility header over a two-column workbench. The portrait video is centered in a dark stage with a marker rail underneath. The right inspector shows Comments and Fields tabs. The inspector remains independently scrollable while the stage stays stable.

### Mobile and tablet

At narrow widths, the video stage takes the page and the inspector becomes a fixed, non-modal bottom drawer. A visible Review button exposes `aria-expanded` and `aria-controls`; Escape closes the drawer and returns focus to the trigger. The drawer never traps focus.

The result must be visually checked at 320, 375, 414, and 768 CSS pixels plus a wide desktop. There must be no horizontal overflow and no interactive label may wrap.

### Interaction details

- Clicking a marker or timecode seeks the real video and preserves keyboard focus.
- The composer captures the current playback position at submit time.
- Replies and resolve/reopen update optimistically, then roll back with an actionable inline error if persistence fails.
- Successful visible mutations are silent; only failures need a prominent notification.
- Comments/Fields tabs implement Arrow Left/Right, Home, and End.
- Async mutation status uses one polite live region. Playback time is not announced continuously.
- All touch targets are at least 44×44 CSS pixels and every hover affordance has a focus equivalent.
- Motion is limited to button press feedback, tab crossfade, and drawer open/close. Reduced-motion collapses spatial motion to short opacity changes.

## Verification

1. Node integration tests cover full and ranged media, HEAD, invalid ranges, API validation, origin/host checks, idempotency, persistence after restart, replies, and resolve/reopen.
2. Pure client-model tests cover timecode formatting, thread ordering, unresolved marker selection, and marker positioning.
3. A real Chrome smoke run uses the actual proxy (or a short derived temporary clip) to verify metadata, playback progress, seeking, comment lifecycle, persistence, keyboard behavior, and responsive overflow.
4. The existing repository test suite remains green.

## Acceptance Criteria

- The documented command opens a usable local review workbench at `http://127.0.0.1:8788/`.
- The supplied portrait proxy plays and seeks through byte ranges.
- A reviewer can add a timecoded comment, reply, resolve, reopen, refresh, and restart without losing data.
- The UAT works with keyboard and touch-sized controls at all required viewport widths.
- No large media, credentials, personal Frame.io data, or local SQLite files enter Git.
- No existing Worker, Supabase, Wrangler deployment, or production route changes.
