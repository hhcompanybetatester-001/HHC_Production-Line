# Hamhang Video Review Integration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Integrate a production-shaped, LAN-capable video review workbench into Hamhang Production Line so an Editor's submitted MP4 becomes the canonical Creative Lead review surface, with durable frame-accurate comments, real-time multi-device updates, and workflow-safe approve/return decisions.

**Architecture:** Keep Hamhang's existing Worker, Supabase Auth/Postgres, project membership, and workflow RPCs as the control plane. Add a normalized review data model keyed by the existing workflow submission UUID, a scoped Durable Object WebSocket channel for compact invalidations, and a LAN Media Agent that owns large video bytes while receiving only short-lived Worker-signed upload/stream tickets. Serve `/review.html` from the existing Worker and make it use the same HTTP-only session, private review API, and workflow decision command as the rest of Production Line.

**Tech Stack:** Cloudflare Worker + Durable Objects, Supabase Postgres/RLS/Edge Functions, vanilla ES modules/CSS, Node.js LAN Media Agent, SQLite-compatible durable registry, Node test runner + PGlite/Miniflare.

**Reference specification:** `docs/superpowers/specs/2026-11-28-hamhang-video-review-integration-design.md`

## Global Constraints

- The canonical review scope is `(project_id, stage_id, submission_id UUID, round_id, artifact_id, revision_number)`; there is no user-created room identity.
- A workflow submission contains exactly one reviewable LAN MP4 and may contain other non-video artifacts. Reject WebM and a second review video.
- Review video acceptance is H.264, optional AAC, constant frame rate at most 120 fps, at most 3840×2160, at most four hours, and at most 2 GiB.
- Existing Supabase Auth sessions, `uat_members`, project role checks, review slots, and `uat_workflow_command(..., 'decide', ...)` remain authoritative.
- A decision reviewer or planner can create blocking root comments. Editors can reply/react but cannot create blocking roots or complete Creative Lead feedback.
- Every approve vote must atomically reject when the current submission has an incomplete, non-deleted blocking root. Old submissions never block a new revision.
- The review scope lifecycle is `pending → returned|superseded|approved → closed`; returned ownership is the slot that rejected, not cancelled co-reviewers.
- The current environment-wide Durable Object remains. It attaches exactly one authorized review scope to each review socket and never trusts a scope supplied after authentication.
- Large media never traverses Supabase Storage or the Worker. The Worker signs upload/stream/download/delete tickets; the Agent validates every claim and performs byte-range streaming.
- Agent commit is an outbound, idempotent Agent→Worker callback. The Agent remains `commit_pending` until it verifies a Worker-signed acknowledgement and never deletes pending data using local clock alone.
- Private review attachments use Supabase Storage through actor-scoped Worker routes; service secrets remain inside the cleanup Edge Function.
- Snapshot and hydration responses are capped at 4 MiB. Initial root and reply lists paginate; WebSocket messages contain compact invalidation envelopes only.
- Every mutation is idempotent, optimistic where appropriate, server-authorized, and ordered according to the lock order in the design specification.
- Browser mutation routes require same-origin requests and authenticated active members. All secrets and tickets are redacted from logs and never placed in query strings when a header is available.
- UI follows the studied Frame.io review DNA: N9 edge-aligned utility header, Workbench macrostructure, black media field, right inspector, compact purple-accent controls, neutral grotesque text, mono timecode, keyboard-visible focus, and responsive inspector collapse.
- Preserve unrelated user changes. Use `apply_patch` for hand-authored file edits. Each task follows RED → GREEN → focused verification → commit.

## Review Focus

The final whole-branch reviewer must explicitly check these high-risk failures:

1. Cross-project or cross-submission data leakage through review RPCs, attachment reads, websocket scopes, or LAN media tickets.
2. An approve decision racing an unresolved blocking comment, producing a workflow closeout despite outstanding feedback.
3. A lost Agent commit acknowledgement causing duplicate artifacts, premature deletion, or an unusable submission.
4. A returned revision leaving the wrong reviewer as comment owner, or cancelled co-reviewers retaining mutation authority.
5. Browser/Agent memory or response-size growth from buffering large MP4s, unbounded comment hydration, or high-frequency playback events.

## Task 1: Create the Normalized Review Data Model and Workflow Invariants

**Files:**

- Modify: `supabase/migrations/20261128110033_uat_video_review.sql`
- Create: `tests/video-review-db.test.mjs`
- Modify if required: `tests/helpers/project-workflow-fixture.mjs`

**Interfaces and invariants:**

- `uat_private.review_scope`: immutable workflow tuple, lifecycle, returned owner slot, current review artifact, version/event cursor.
- `uat_private.review_comment`: root/reply tree, frame milliseconds/frame index, body, blocking/completed/deleted state, creator/editor metadata, annotation payload.
- `uat_private.review_reaction`, `review_attachment`, `review_event`, `review_receipt`, and per-user `review_cursor`.
- `public.uat_review_snapshot(target_scope uuid, root_after bigint, root_limit integer, reply_limit integer)` returns bounded actor-scoped JSON.
- `public.uat_review_mutate(target_scope uuid, expected_version bigint, operation text, payload jsonb, request_id uuid)` serializes receipt→scope locks and returns `{scope_version,event_cursor,result}`.
- `public.uat_review_delta(target_scope uuid, after_cursor bigint, page_size integer)` and `public.uat_review_hydrate(target_scope uuid, ids uuid[])` are bounded and actor-scoped.
- Extend artifact metadata for LAN media state without exposing ticket secrets.
- `wf_submit` materializes exactly one review scope for exactly one committed MP4.
- `wf_review(... approve ...)` takes the review scope lock after the project lock and refuses approval while an incomplete current-submission blocking root exists.

- [ ] Write failing PGlite tests for scope materialization, actor visibility, role permissions, root/reply rules, completion ownership, edit/delete history, idempotency, pagination, and event cursors.
- [ ] Write a failing concurrency/invariant test proving approve cannot pass an unresolved current-submission blocker and old-submission blockers do not block a resubmission.
- [ ] Implement tables, constraints, indexes, grants/revokes, RLS/definer functions, bounded payload validation, and workflow hooks in the CLI-created migration.
- [ ] Run `node --test tests/video-review-db.test.mjs` and confirm green.
- [ ] Run the existing workflow database tests and confirm no regression.
- [ ] Commit with message `feat: add workflow-scoped video review model`.

## Task 2: Add Signed Media Protocol and Review HTTP API

**Files:**

- Create: `review-media-protocol.mjs`
- Create: `review-api.mjs`
- Modify: `workflow-api.mjs`
- Modify: `worker.mjs`
- Create: `tests/video-review-media-protocol.test.mjs`
- Create: `tests/video-review-api.test.mjs`

**Interfaces:**

- `signMediaTicket(env, claims)` and `verifyMediaTicket(env, token, expected)` use Web Crypto HMAC-SHA-256, explicit audience/action, nonce, scope tuple, byte limit, and short expiry.
- `signAgentMessage(env, body)` / `verifyAgentMessage(...)` protect commit callbacks and stored acknowledgements with a distinct key.
- `isReviewApi(pathname)` and `reviewApi(request, env, ctx, helpers)` own `/api/review/*` plus `/api/internal/review-media/commit`.
- Browser endpoints: scope snapshot, delta, hydration, comment/reply/edit/delete/complete, reaction, attachment reserve/complete/read, media upload ticket, stream ticket, download ticket, and decision.
- Agent callback accepts an idempotent inspection result and returns a signed `committed|expired` acknowledgement whose exact bytes are replayable.
- All browser responses use `Cache-Control: no-store`, no ticket appears in logs, and JSON bodies/responses enforce the design limits.

- [ ] Write protocol tests for tampering, wrong audience/action/scope, expiry boundaries, nonce replay identity, and deterministic signed acknowledgements.
- [ ] Write Worker tests for UAT gate, auth, origin, role/scoping, RPC mapping, safe errors, response caps, and streaming-friendly ticket creation.
- [ ] Implement the protocol and API as small modules with request bodies read once and no floating promises.
- [ ] Wire routes and workflow shell guards into the Worker without weakening existing session revocation.
- [ ] Run the two focused test files, then existing Worker/workflow API tests.
- [ ] Commit with message `feat: add private video review api and media tickets`.

## Task 3: Scope Realtime Review Invalidation

**Files:**

- Modify: `sync-hub.mjs`
- Modify: `sync-notifications.mjs`
- Modify: `public/auto-refresh.js`
- Modify: `worker.mjs`
- Create: `tests/video-review-sync.test.mjs`
- Modify: `tests/worker-sync.test.mjs`

**Interfaces:**

- `/api/sync?area=review&scope=<uuid>` is accepted only after the Worker verifies the actor can access that exact scope.
- WebSocket attachment stores `{environment,user_id,session_id,area:'review',scope_id,expires_at,primed}` within the Durable Object attachment size limit.
- `notifyReviewCommitted(env, scopeId, recipients, cursor, version)` sends compact `{type:'invalidate',area:'review',scope_id,cursor,version}` only to matching scope sockets.
- Logout/access revocation retains existing user/session close behavior across review sockets.

- [ ] Write failing tests for exact-scope delivery, no cross-scope/environment/user widening, malformed scope rejection, logout closure, and reconnect cursor recovery.
- [ ] Extend allowlists, verified identity, attachment checks, and `auto-refresh` review subscription support.
- [ ] Ensure playback events never broadcast and comment mutation bursts coalesce at the client.
- [ ] Run focused sync tests and all pre-existing sync tests.
- [ ] Commit with message `feat: add scoped realtime review updates`.

## Task 4: Add Private Attachment Cleanup Edge Function

**Files:**

- Create with Supabase CLI: `supabase/functions/uat-review-cleanup/index.ts`
- Create: `tests/video-review-cleanup.test.mjs`
- Modify: `supabase/config.toml` if scheduling/configuration is repository-owned
- Modify: `.dev.vars.example`

**Interfaces:**

- Edge Function accepts only the configured cleanup bearer/Worker credential.
- Uses `SUPABASE_SECRET_KEY` or the current `SUPABASE_SECRET_KEYS` secret selection inside the function, never browser/Worker output.
- Deletes orphaned temporary attachment objects only after authoritative database selection and records/retries failures.
- Cleanup is idempotent and bounded per invocation.

- [ ] Generate the function with `npx supabase functions new uat-review-cleanup`.
- [ ] Write failing handler tests for missing credential, invalid secret configuration, bounded selection, object deletion, retry safety, and no deletion of committed attachments.
- [ ] Implement the Edge Function and document scheduled invocation configuration.
- [ ] Run focused tests and type/syntax verification.
- [ ] Commit with message `feat: clean abandoned review attachments`.

## Task 5: Build the LAN Media Agent

**Files:**

- Create: `review-media-agent-store.mjs`
- Create: `tools/review-media-agent.mjs`
- Create: `tests/video-review-media-agent.test.mjs`
- Modify: `package.json`
- Modify: `.gitignore`

**Interfaces:**

- `createMediaAgent(options)` accepts explicit bind host, advertised HTTPS origin, data directory, Worker origin, public signing key/secret configuration, `ffprobe` path, and clock/fetch injections for tests.
- `PUT /v1/media/:artifactId` streams a ticket-authorized body to a temporary file while hashing and enforcing the 2 GiB limit; it never buffers the MP4.
- `GET|HEAD /v1/media/:artifactId` implements a single RFC byte range with strong ETag, `If-Range`, correct 206/416, and stream/download disposition derived from the ticket action.
- Registry states are `receiving|inspecting|commit_pending|committed|expired|deleting|deleted` with immutable scope metadata and stored signed acknowledgement.
- `ffprobe` inspection enforces MP4/H.264/optional AAC/CFR/resolution/fps/duration and posts the idempotent Agent→Worker commit callback until a signed terminal acknowledgement is verified.
- Delete and expiry follow Worker-signed authority; Agent local time alone cannot delete `commit_pending` bytes.

- [ ] Write failing tests using a fake probe and small streams for signature/auth, chunked upload, digest/limit, inspection acceptance/rejection, lost-ack retry, restart recovery, byte ranges, HEAD, download headers, and signed delete/expiry.
- [ ] Implement registry and server with streaming Node APIs and crash-safe atomic metadata writes/SQLite-compatible semantics.
- [ ] Add `npm run dev:review-media` and environment validation with safe startup failure.
- [ ] Run focused tests, including a process restart round-trip.
- [ ] Commit with message `feat: add durable lan video media agent`.

## Task 6: Integrate Review Media into Workflow Submission

**Files:**

- Modify: `workflow-api.mjs`
- Modify: `public/workflows.js`
- Modify: `public/workflows.css`
- Modify: `public/workflows.html`
- Create: `tests/video-review-workflow.test.mjs`
- Modify: existing workflow UI/API tests as needed

**Behavior:**

- A video stage exposes a LAN MP4 picker, validates MIME/extension/size before ticket creation, shows byte progress, persists retry identity, and waits for authoritative commit before submission.
- Submission sends the committed review artifact UUID alongside supporting artifact UUIDs and opens `/review.html?project=<uuid>&submission=<uuid>` after the workflow command materializes the scope.
- WebM, a second video, uncommitted media, and metadata mismatch are rejected server-side even when browser validation is bypassed.
- Returned Editors see the latest Review link and can reply/react to the feedback they received.

- [ ] Write failing UI/API tests for valid upload sequencing, retry after lost response, reject cases, submit enablement, and returned deep links.
- [ ] Implement the workflow upload controller and API validation without changing legacy evidence uploads.
- [ ] Run focused tests and existing workflow tests.
- [ ] Commit with message `feat: connect workflow submissions to video review`.

## Task 7: Build the Frame-Accurate Review Workbench

**Files:**

- Create: `public/review.html`
- Create: `public/review.css`
- Create: `public/review.js`
- Create: `public/review-model.js`
- Create: `public/review-annotations.js`
- Modify: `public/tokens.css`
- Modify: `workflow-api.mjs`
- Create: `tests/video-review-ui.test.mjs`
- Modify: `.hallmark/log.json`

**UI and interaction contract:**

- Header: back, project/stage filename identity, version/revision selector, connection state, download, inspector toggle.
- Main Workbench: black video field with native-decoded MP4, custom play/pause, scrubber, volume, speed, frame step, fullscreen, HD/status, mono `HH:MM:SS:FF` timecode.
- Timeline: current-time playhead, root markers at exact frame/time, active marker selection, unresolved/complete distinction, accessible keyboard controls.
- Inspector: Comments/Fields tabs, all-comment toolbar, sort/search/filter menu, virtual/bounded thread list, composer pinned to current frame, connection/error/empty/loading states.
- Responsive: inspector becomes a drawer under the breakpoint; video remains primary; touch targets and keyboard-visible focus meet accessibility constraints.
- Browser gets media URL via a same-origin Worker ticket response and sends the ticket to the LAN Agent in the required header; no secret is stored in local storage.

- [ ] Before editing UI, record the Hallmark preflight for audience, use, tone, studied DNA, macrostructure, navigation, typography, color, layout, motion, and selected component archetypes.
- [ ] Write failing model/UI tests for SMPTE/time mapping, marker positioning, player state, pagination, preserved selection, stale response discard, responsive shell, accessibility names, and API-only data flow.
- [ ] Implement semantic HTML, model modules, player/timeline controller, bounded snapshot/delta hydration, realtime fallback, and responsive inspector.
- [ ] Update Hallmark stamp/log for every hand-authored UI file.
- [ ] Run focused UI/Hallmark tests.
- [ ] Commit with message `feat: build integrated video review workbench`.

## Task 8: Complete Frame.io-Style Review Parity and Workflow Decisions

**Files:**

- Modify: `public/review.html`
- Modify: `public/review.css`
- Modify: `public/review.js`
- Modify: `public/review-model.js`
- Modify: `public/review-annotations.js`
- Modify: `review-api.mjs`
- Modify: `tests/video-review-ui.test.mjs`
- Modify: `tests/video-review-api.test.mjs`
- Modify: `.hallmark/log.json`

**Behavior:**

- Comment roots, replies, mentions, hashtags, emoji reactions, private attachments, frame/region/freehand annotations, edit/delete, complete/reopen, unread cursor, person/type/status filters, search, sort, and Fields metadata work against the real API.
- Root creation captures the paused/current frame; marker navigation seeks accurately; annotations render against contain-fit video coordinates.
- Creative Lead decision footer shows outstanding blocking count. Return requires a reason/root link; approve is atomically prevented by outstanding blockers.
- Editor permissions are visibly different from reviewer/planner permissions and enforced again by the server.
- Offline/reconnect behavior preserves an unsent draft, never replays an acknowledged mutation with a new key, and hydrates missed deltas from the cursor.

- [ ] Add failing tests for every parity capability and permission boundary, including concurrent edit/delete/complete and approve/comment races.
- [ ] Implement one feature slice at a time with idempotent request keys and optimistic UI only where rollback is unambiguous.
- [ ] Verify keyboard paths, screen-reader labels, reduced motion, Thai text wrapping, and narrow viewport behavior.
- [ ] Run all review-focused tests.
- [ ] Commit with message `feat: complete review comments and approval parity`.

## Task 9: Prove End-to-End Local/LAN UAT and Document Operation

**Files:**

- Create: `tools/check-video-review-uat.mjs`
- Create or modify: `README.md`
- Modify: `.dev.vars.example`
- Modify: `wrangler.planner-uat.jsonc`
- Modify: `package.json`
- Modify: `.hallmark/log.json`
- Modify tests/docs discovered during verification only when required

**Acceptance path:**

1. Start Supabase/UAT Worker and HTTPS LAN Media Agent with trusted office DNS/certificate.
2. Editor signs in on device A, uploads a conforming MP4, submits it, and sees the committed review deep link.
3. Creative Lead signs in on device B, opens the review, adds a frame comment/annotation, and device A receives the update in real time.
4. Editor replies; Creative Lead completes the root and approves; Production Line advances the existing workflow.
5. A second run returns a revision; only the rejecting slot owns the returned feedback, and the next submission is not blocked by prior roots.
6. Range playback, download permission, logout revocation, Agent restart/retry, disconnect/reconnect, and narrow viewport all remain correct.

- [ ] Add a deterministic smoke checker for config, Worker/Agent health, auth-preserving review shell, signed ticket flow, media range, comment mutation, realtime invalidation, and decision invariant.
- [ ] Document exact Windows commands, DNS/certificate prerequisites, environment variables, backup paths, and rollback that preserves review audit data.
- [ ] Run focused smoke tests against local services and inspect desktop + narrow screenshots in the browser.
- [ ] Run `npm test` and capture the final pass/fail counts.
- [ ] Run Hallmark `slop-test.md` and `contract.md` handoff checks only after the build is complete; fix all blockers and update stamps.
- [ ] Request a whole-branch review against the Review Focus, fix findings, and rerun verification.
- [ ] Commit with message `test: verify integrated lan video review uat`.

## Final Verification Gate

- [ ] `git diff --check` passes.
- [ ] Every new database/Worker/Agent/UI mutation has a witnessed failing test from its RED step and a passing focused test from its GREEN step.
- [ ] Full `npm test` passes from a clean process.
- [ ] The browser acceptance path is performed on both desktop and narrow layout with no console error.
- [ ] No video byte path buffers the complete file in Worker, browser, or Agent memory.
- [ ] No review API, realtime event, attachment, or media ticket can cross project/submission scope.
- [ ] Approve and blocking-comment races are serialized and covered by tests.
- [ ] Existing Hamhang accounts, session revocation, workflow inbox, evidence artifacts, and closeout reports still work.
- [ ] Final branch reviewer reports no unresolved Critical or Important findings.

