# Local Video Review UAT Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to execute this plan task-by-task. Every behavior change follows test-driven development: observe the focused test fail for the expected reason before writing the implementation, then make it pass.

**Goal:** Deliver a functional local-only Hamhang video review UAT that plays the real proxy, persists timecoded review conversations, and is ready for an operator to run from the repository.

**Architecture:** A dependency-free Node loopback service serves a dedicated vanilla HTML/CSS/ES-module workbench, an SQLite-backed review API, and the configured external video with byte-range support. Existing Worker, Supabase, and deploy surfaces remain untouched.

**Tech Stack:** Node.js 24 standard library, built-in `node:sqlite`, vanilla HTML/CSS/JavaScript, Node test runner, real Chrome for final smoke verification.

**Spec:** `docs/superpowers/specs/2026-11-27-local-video-review-uat-design.md`

## Global Constraints

- Bind only to `127.0.0.1`; default port is `8788`.
- Do not edit Worker handlers, Supabase migrations, Wrangler configurations, public deployment bundles, or existing production routes.
- Never copy the video into the repository. The media path is a CLI argument and remains external.
- Never copy real Frame.io comment text, names, or linked URLs. Seed data must be clearly synthetic.
- Persist local review data at ignored `.wrangler/review-uat/comments.sqlite` by default.
- Add no third-party runtime or test dependency. Use Node's built-ins and the already installed repository dependencies only.
- New nontrivial JavaScript behavior must have a focused test that was seen failing first.
- Exact static routes only; validate Host, require same-origin mutation requests, cap JSON bodies, and render user text with `textContent`.
- Page-owned design values live in `review-uat/tokens.css`, use OKLCH colors, and follow the Hallmark Workbench/Midnight contract.
- Verify responsive behavior at 320, 375, 414, and 768 CSS pixels and a wide desktop; no horizontal overflow or wrapping interactive labels.
- Keep the solution local and reversible. Do not publish, deploy, create credentials, or delete existing user data.

## Review Focus

Reviewers must pay special attention to:

1. Closed, open-ended, suffix, invalid, multiple, and unsatisfiable media ranges, including HEAD semantics.
2. Host/origin enforcement, exact static routing, bounded request bodies, and absence of path disclosure or traversal.
3. SQLite restart persistence, asset scoping, UUID idempotency/conflicts, replies, and resolve/reopen behavior.
4. Safe client rendering, rollback/error behavior, malformed API responses, and media failures.
5. Keyboard tabs, drawer Escape/focus return, 44px targets, reduced motion, and overflow at every required viewport.

## Task 1: Build the loopback review service

**Files:**

- Create: `tools/serve-review-uat.mjs`
- Create: `tests/review-uat-server.test.mjs`
- Modify: `package.json`

### Requirements

1. Start with failing integration tests that import the proposed server factory and use temporary media/database files.
2. Cover startup validation, exact static-route behavior before the UI files exist, `GET /api/review`, and the stable error envelope.
3. Cover full media GET/HEAD plus closed, open-ended, suffix, malformed, multiple, and unsatisfiable range requests with exact status and headers.
4. Cover rejected Host, rejected missing/cross-origin mutations, malformed/oversized JSON, and unknown request properties.
5. Cover top-level creation, trimmed validation, identical retry, UUID conflict, reply creation, missing parent, resolve, reopen, asset separation, and database persistence after server restart.
6. Implement the smallest service that passes those tests:
   - Export `createReviewServer(options)` for tests and CLI use.
   - Validate the media file and derive an opaque version key from path/stat data.
   - Initialize SQLite and seed three deterministic synthetic Thai threads only when seeding is enabled and the asset has no threads.
   - Expose the four API operations and single-range media delivery described by the design.
   - Serve only an explicit map of `/`, `/index.html`, `/tokens.css`, `/review.css`, `/review-model.js`, and `/review.js` from `review-uat/`.
   - Close streams, server, and database cleanly.
   - Print the local URL and media filename on successful CLI startup; handle Ctrl+C without a stack trace.
7. Add `dev:review` to `package.json` using `node --disable-warning=ExperimentalWarning tools/serve-review-uat.mjs`.
8. Run the focused file, then the full repository suite once. Commit only Task 1 files.

### Verification

```powershell
node --disable-warning=ExperimentalWarning --test tests/review-uat-server.test.mjs
npm.cmd test
```

### Commit

`feat(review-uat): add local review service`

## Task 2: Build the accessible review workbench and operator handoff

**Files:**

- Create: `review-uat/index.html`
- Create: `review-uat/tokens.css`
- Create: `review-uat/review.css`
- Create: `review-uat/review-model.js`
- Create: `review-uat/review.js`
- Create: `tests/review-uat-ui.test.mjs`
- Create: `.hallmark/preflight.json`
- Create: `.hallmark/log.json`
- Modify: `README.md`

### Requirements

1. Begin with failing pure-model tests for:
   - `formatTimecode(ms, fps)` with zero, minute/hour boundaries, and frame carry.
   - Stable thread ordering by time and creation time.
   - Selection of unresolved marker threads.
   - Marker percentages for unknown, zero, clamped, and valid durations.
2. Implement the pure functions in `review-model.js`, then make the focused tests pass before wiring the DOM.
3. Build semantic HTML for:
   - Minimal Hamhang/local-UAT utility header.
   - Portrait `<video playsinline preload="metadata">` stage using `/api/review/media`.
   - Current-time/duration readout and a separate unresolved marker rail.
   - Comments and Fields tabs with correct roles and relationships.
   - Visible author and comment labels, stable helper/error space, and a current-time submit action.
   - Loading skeleton, contextual empty state, inline error/retry state, and polite mutation live region.
   - Mobile Review drawer trigger with `aria-expanded`/`aria-controls`.
4. Implement the browser controller with no unsafe HTML:
   - Load review state and enrich fields on `loadedmetadata`.
   - Seek from markers/timecodes and keep the marker rail synchronized with duration.
   - Create threads with `crypto.randomUUID()`, create replies, resolve, and reopen.
   - Render all API/user strings through node properties such as `textContent`.
   - Perform optimistic resolve/reopen with rollback on failure; keep creates/replies visibly in-flight and retryable.
   - Implement Arrow Left/Right, Home, and End tabs.
   - Close the mobile drawer with Escape and restore trigger focus.
   - Persist only the reviewer's display name in localStorage; do not persist comments client-side.
5. Implement the locked Hallmark visual system:
   - First non-empty line of `tokens.css` is the combined pre-emit critique/design stamp.
   - OKLCH Midnight tokens, a single purple-magenta accent, verified accent-ink/focus contrast, Geist display and Noto Sans Thai body fallbacks.
   - Mobile-first Workbench layout; inspector becomes a non-modal bottom drawer and returns to a static right rail at the content breakpoint.
   - No gradients, pure black/white, decorative glow, `transition-all`, hover-only behavior, or layout-property animation.
   - 44px controls, instant focus-visible rings, constant input border widths, and reduced-motion rules.
6. Record the Hallmark preflight and one log entry dated `2026-11-27` for Workbench/Midnight/real video.
7. Add a concise README section with prerequisites, the exact command for the supplied proxy, URL, persistence location, reset instructions that name (but do not execute) the one database file to remove, and explicit local-only limitations.
8. Run the focused model tests, server tests, and the full repository suite once. Commit only Task 2 files.

### Verification

```powershell
node --disable-warning=ExperimentalWarning --test tests/review-uat-ui.test.mjs
node --disable-warning=ExperimentalWarning --test tests/review-uat-server.test.mjs
npm.cmd test
```

### Commit

`feat(review-uat): add responsive review workbench`

## Controller Verification After Both Tasks

The controller performs these checks after task reviews pass:

1. Start the documented command with the actual proxy in a retained local session.
2. Verify `GET /` and a byte range with direct HTTP checks.
3. Open the page in real Chrome and verify playback progresses, seeking works, a timestamped thread persists after refresh and server restart, replies work, and resolve/reopen changes the marker rail.
4. Verify Comments/Fields keyboard navigation plus mobile drawer Escape/focus return.
5. Inspect 320, 375, 414, 768, and wide desktop viewports for overflow, clipping, wrapped affordances, and layout defects.
6. Run Hallmark `slop-test.md` and `contract.md` gates, then run the entire repository suite from a clean working tree.
7. Obtain a final whole-branch code review against the recorded base SHA and resolve every Critical or Important finding before handoff.
