# Hamhang Video Review Integration Design

**Date:** 2026-11-28  
**Status:** Draft for product approval  
**Audience:** Hamhang Editors, Creative Leads, planners, and UAT operators

## Outcome

Make the Frame.io-inspired Review workbench a first-class step in the existing Hamhang Production Line workflow.

When an Editor submits a draft video for a stage, the assigned Creative Lead opens that exact submitted revision in the Review workbench, plays the video, leaves frame/time-anchored feedback, collaborates with the Editor in real time, and then uses the existing Hamhang approve/return workflow decision.

The browser page and review state use the existing Hamhang account, project, membership, revision, and workflow authorization model. Video bytes remain on a designated Media Agent inside the office LAN for this UAT. The Hamhang UAT backend remains the control plane for identity, metadata, comments, permissions, and workflow decisions.

## Product Decisions

1. There is no separate “review room.” The review scope is the existing tuple:
   `project -> stage -> submission revision -> video artifact`.
2. A comment author is always the authenticated `uat_members.user_id`; a browser-supplied display name is never authoritative.
3. The existing workflow submission and review round remain authoritative. Comments do not silently approve or return work.
4. The Review page exposes the existing Creative Lead actions, “ส่งกลับแก้ไข” and “อนุมัติฉบับ,” so the reviewer does not need to leave the workbench.
5. Approving the current submission is blocked only by incomplete, non-deleted root threads on that submission's reviewable video. Threads on prior submissions remain visible but do not block a later submission.
6. Replies never create timeline markers. Root comments do.
7. Each revision keeps its own immutable media identity and time-anchored review history. Prior revisions remain selectable and auditable.
8. Review content is stored in normalized private tables, not in the workflow project's JSON runtime, so a long discussion cannot consume the existing 6 MiB project-history budget.
9. A submission may contain supporting artifacts, but this UAT permits exactly one reviewable LAN video artifact per submission. This removes ambiguous unread, marker, approval, and media-selection behavior.
10. Only a pending reviewer for the current review round or the project's authorized planner may create a blocking root thread. The active Editor may reply, mention, react, and attach evidence but cannot create a thread that vetoes approval or mark Creative Lead feedback complete.

## Existing System Reused

The design extends rather than replaces these shipped Hamhang capabilities:

- `uat_members`, Supabase authentication, and the existing HttpOnly Hamhang session.
- `workflow_project`, stage assignments, ordered reviewers, review rounds, submissions, and artifact IDs.
- `wf_access`, `wf_plans`, artifact visibility, and security-definer RPC boundaries.
- Existing `decide` commands for approve/return and the project version conflict guard.
- Existing WebSocket/Durable Object invalidation pattern and guarded polling fallback.
- Existing workflow revision cards, artifact upload lifecycle, audit identity snapshots, and UAT-only deployment guards.

The current standalone `review-uat` page and `tools/serve-review-uat.mjs` remain a useful visual/player prototype. Their browser behavior, local range streaming, comment model tests, and accessibility patterns are inputs to the integrated feature; their local display-name identity and isolated SQLite comment store are not carried into the integrated architecture.

## Canonical Identifiers and Review Scope

“Revision” has two representations in the existing workflow. The canonical API/database identity is the submission UUID stored at `submission.id` and referenced by `round.revision_id`. The integer `submission.revision` is display-only.

Every review request is bound to this immutable tuple:

`(project_id, stage_id, submission_id, round_id, artifact_id, revision_number)`

A normalized `workflow_review_scope` row is created inside the existing `submit` transaction for the one LAN video artifact. It foreign-keys the project and artifact, records the immutable submission/round UUIDs extracted from the locked workflow JSON, and stores the display revision number. Because submissions and rounds currently live inside JSON, this materialized scope is the database anchor for comments, events, cursors, tickets, and realtime invalidation.

Every RPC re-locks or reads the owning workflow project and proves that:

- the stage exists in the project plan;
- the submission UUID belongs to that stage;
- the review round references that submission UUID;
- the artifact ID is present in that submission's `artifact_ids`;
- the artifact is the scope's single reviewable LAN video;
- the caller still passes the relevant workflow access/capability check.

The page URL carries all IDs for navigation, and the API path carries project, stage, submission, and artifact. A mismatched query or path component fails closed rather than being silently derived from another project object.

## Runtime Topology

```text
Editor / Creative Lead browser
  |-- Hamhang UAT HTTPS ----------------------> Cloudflare Worker
  |                                               |-- Supabase Auth/Postgres/Storage
  |                                               `-- Review Sync Durable Object
  |
  `-- signed HTTPS media requests over LAN ----> Hamhang Media Agent
                                                   `-- local video store + FFmpeg metadata
```

### Cloud control plane

The existing Hamhang UAT origin serves the Project Workflow and Review UI. It authenticates the user, authorizes every read and mutation, persists review state in Supabase, issues short-lived media tickets, and broadcasts invalidation after committed review changes.

### LAN media plane

A designated office machine runs a Node Media Agent derived from the proven local review service. It:

- accepts signed, bounded video uploads directly from the Editor's browser;
- writes to a temporary file, calculates SHA-256 while streaming, inspects media with FFprobe, and atomically publishes only a verified file;
- stores no Hamhang password, session cookie, or Supabase service credential;
- verifies short-lived HMAC tickets issued by the Hamhang Worker;
- serves byte ranges, `HEAD`, inline playback, poster/rendition metadata, and authorized downloads;
- never exposes a local filesystem path to the browser or cloud database.

The Media Agent must use HTTPS trusted by every UAT device. Its CORS allowlist contains only the configured Hamhang UAT origin, and its Private Network Access preflight is explicit. If it is unavailable, project metadata and comments still load, but playback/upload shows a recoverable “LAN media unavailable” state.

## Workflow Journey

### 1. Editor submits a video draft

1. The Editor opens the existing active stage and chooses a video file in the submit dialog.
2. Every selected `video/mp4` takes the LAN path. `POST /api/workflows/artifacts/lan/reserve` creates a LAN artifact in `reserved` state using the current project/stage/owner authorization and the browser-declared filename, MIME, and exact byte size. The authoritative SHA-256 is intentionally absent until the Agent verifies the stream.
3. `POST /api/workflows/artifacts/:artifact/lan/upload-ticket` returns a short-lived, single-use upload ticket scoped to the artifact ID, user ID, project ID, stage ID, exact byte count, MIME family, Media Agent ID, and admission expiry.
4. The browser streams the file directly to the LAN Media Agent with upload progress. The file does not transit Cloudflare or Supabase Storage.
5. The Media Agent returns a signed receipt containing the artifact ID, byte size, SHA-256, media dimensions, duration, frame rate, codecs, and available renditions.
6. After local verification, the Agent enters `commit_pending` and makes a signed outbound callback to Hamhang. The Worker atomically verifies the receipt through a Worker-only database boundary, sets the cloud artifact `committed/uploaded`, and returns a signed acknowledgement. The Agent retries the identical receipt until it verifies that acknowledgement, then marks the local file committed. The browser only polls authorized status; it is not part of the commit correctness path.
7. The existing `submit` command accepts only a committed/uploaded artifact, creates the submission UUID and review round, marks the artifact `submitted`, and materializes `workflow_review_scope` in the same transaction. If submission fails after upload, the committed reservation can be retried rather than uploading again.

Non-video attachments continue through the existing Supabase artifact flow. Comment attachments use a separate, bounded private review-attachment flow and do not go to the LAN video store.

The submit UI never routes an MP4 through the existing 20 MiB Supabase uploader, regardless of its size. WebM and a second video in the same submission are rejected before reservation. A verified LAN MP4 satisfies the existing `submission_kind = file|link` retained-evidence requirement. Stages that submit text or non-video evidence remain valid without a video; only a submitted `storage_kind = 'lan_media'` artifact receives the Review action.

### 2. Creative Lead opens Review

The video artifact in “ฉบับที่กำลังตรวจ” gains a primary “ตรวจวิดีโอ” action. It opens:

`/review.html?project=<project>&stage=<stage>&submission=<submission-uuid>&artifact=<artifact>`

The initial review API validates all four IDs against the authenticated project detail. A user cannot substitute an artifact from another project or revision. The API returns only authorized project identity snapshots, review capabilities, media metadata, fields, comment snapshot, unread state, and a short-lived playback ticket.

### 3. Collaborative review

Editors, decision/returned-scope reviewers, recorded replacement reviewers, and authorized project planners who pass current `wf_access` may view the review. Mutation rights are narrower and follow the lifecycle matrix below. Root threads can carry an exact time, optional duration range, annotation, attachments, mentions, hashtags, reactions, and completion state.

The browser opens the existing authenticated environment-wide WebSocket after the snapshot loads, adding one server-validated review-scope ID to its socket attachment. Keeping a single Durable Object instance preserves central logout, account suspension, and session-revocation disconnect behavior. Clients cannot publish over the socket. A successful API mutation targets matching socket attachments with only an invalidation watermark; each client fetches authorized deltas from the API. A 15-second guarded poll remains the recovery path.

### 4. Return or approve

The Review header shows the current workflow state and actions only when the existing capability model permits them.

- **Return:** uses the current `decide` command with `decision = return`, the existing reviewer slot, a required reason, and optional `review_thread_ids` containing at most 20 unique, non-deleted root UUIDs from the current scope. The field is allowed only for return and is recorded in the workflow event for navigation, never as copied comment text.
- **Approve:** uses the same command with `decision = approve`. Every approve vote—not only the final vote—performs a race-safe check that the current submission's single review scope has no incomplete, non-deleted root threads. Prior submissions do not block. If another authorized reviewer creates/reopens a thread concurrently, approval returns a conflict and refreshes the review.

The review snapshot returns the current `project_version`, `round_id`, and the caller's pending `slot_id` when the caller has decision authority. Worker exact-key validation and `wf_review` are extended together for `review_thread_ids`.

The workflow event records counts and referenced thread IDs, never comment bodies or attachment contents. Review history remains in the dedicated review ledger.

## Review Page Contract

The visual and interaction contract follows the studied reference while remaining Hamhang-branded.

### Layout and design DNA

- Workbench macrostructure: 48 px utility header, black media stage, and a compact right inspector normally capped near 376 px.
- At desktop widths, stage and inspector share one stable row; at narrow widths the inspector becomes a bottom drawer.
- Dense dark neutral surfaces, 1 px boundaries, 6-8 px corner radii, small recurring purple accent, neutral grotesque UI type, and tabular/monospace timecode.
- Portrait media remains centered without cropping by default. Controls do not imitate browser chrome and never use Frame.io names, logos, icons, or proprietary assets.
- Motion is purposeful and brief: menu/drawer state, selected marker, new-comment head, loading, and optimistic mutation feedback. Reduced motion is honored.

### Header

- Back to the originating Hamhang project.
- Project / stage / filename breadcrumb and revision selector.
- Authenticated Hamhang identity.
- Workflow state and Creative Lead approve/return actions when permitted.
- Authorized Download and inspector visibility controls.

### Player and timeline

- Real play/pause, seek/scrub, loop, mute/volume, playback rate, time format, zoom, fullscreen, and picture-in-picture when supported.
- Viewer settings show only honest available renditions and features.
- Time formats: standard, frames, and source timecode.
- Timeline playhead, colored author markers, selected marker state, stacked overlaps, optional duration ranges, and marker visibility toggle.
- Clicking a marker seeks to its root comment. Arrow keys advance frames while focus is in the viewer; shortcuts never steal typing keys from the composer.
- Annotation overlay displays the selected thread's normalized drawing at the anchored frame.

### Comments inspector

- Comments and Fields tabs with keyboard navigation.
- Toolbar: result label, filter, sort, search, and more menu.
- Filters: annotations, attachments, complete, incomplete, unread, mentions/reactions, hashtag, and person.
- Sorts: timecode, oldest, newest, commenter, and completion. Unsupported reference sorts such as page number remain absent rather than appearing nonfunctional.
- Root comments, one-level replies, edited state, read state, reactions, copy link, edit own content, soft-delete own content, reply, complete/reopen, and read-more expansion.
- `@mentions` use explicit authenticated user IDs behind display tokens. Hashtags are normalized server-side.
- The fixed composer contains current timestamp, remove timestamp, plain rich-text-safe entry, emoji, attachment, annotation, and submit.
- Annotation tools: freehand, arrow, rectangle, ellipse, color, undo, and clear. Coordinates are stored normalized to the source frame.

### Fields

- Project and stage.
- Revision number and review-round state.
- Submitted by / submitted at.
- Filename, MIME, byte size, SHA-256.
- Duration, dimensions, frame rate, codecs, and available rendition quality.
- Media Agent status without disclosing its local filesystem path.

## Data Model

All tables live in `uat_private`, have RLS enabled, and are revoked from direct client roles. Browser access is exclusively through bounded security-definer RPCs and Worker validation.

### Artifact extensions

Extend `workflow_artifact` with:

- `storage_kind`: `supabase` or `lan_media`;
- `media_agent_id`: nullable opaque configured ID;
- `media_metadata`: bounded JSON containing duration, dimensions, rational constant frame rate, zero-based source-timecode start, codecs, poster, and renditions;
- `upload_receipt_id`: unique receipt replay guard.
- `media_deleted_at`: nullable timestamp for an explicitly pruned closed-project video.
- `lan_state`: `reserved`, `committed`, `expired`, or `deleted`, with `reserved_at`, `expires_at`, and nullable `expired_at`. The Agent independently tracks `staging`, `commit_pending`, `committed`, and `deleted`.

Existing Supabase artifacts retain their current non-null path/hash and upload flow. A LAN artifact keeps the existing opaque logical path (`project UUID/artifact UUID`) but allows `sha256_hex` to be null only while `storage_kind = 'lan_media'` and `uploaded = false`. Its declared byte size is known at reservation; finalization must match it exactly and fill the authoritative hash before setting `uploaded = true`. Check constraints prevent a submitted artifact from being unverified.

The LAN artifact state machine is:

Cloud: `reserved -> committed/uploaded -> submitted`, with `reserved -> expired` and closed-project `committed -> deleted` exits. Agent: `staging -> commit_pending -> committed`, with pre-commit expiry cleanup and closed-project `committed -> deleted`.

`workflow_artifact.sha256_hex` and `byte_size` are the only file-identity sources of truth; media metadata does not duplicate them. The first verified Agent receipt freezes that identity. A later different receipt conflicts, while identical receipt and submission retries are idempotent. No LAN hostname or filesystem path is persisted in a comment or workflow event. The Worker maps the configured Media Agent ID to its UAT endpoint.

A `reserved` LAN artifact remains uploadable for 24 hours. The Worker may issue fresh upload tickets until expiry. The Agent permits only one active stream per artifact (`409` for a concurrent stream), gives every nonce a separate staging file, and permits a fresh nonce after the prior stream is closed/aborted. The first verified receipt wins.

Upload verification uses a retryable Agent-to-Worker acknowledgement protocol so neither side depends on a browser response:

1. After hashing/probing/publishing, the Agent stores a signed immutable upload receipt and local state `commit_pending`.
2. The Agent calls `POST /api/internal/review-media/commit` over outbound HTTPS with that receipt and its Agent authentication. The Worker validates the directional signature, Agent ID, reservation, expiry, declared size, and first-receipt identity; it atomically sets cloud `lan_state = committed` and `uploaded = true` through the Worker-only RPC.
3. The Worker returns a signed acknowledgement containing artifact, receipt ID, committed state, and expiry. Identical callback retries return the same acknowledgement. Only after verifying it does the Agent set local state `committed`.
4. If the reservation has expired before cloud commit, the Worker returns a signed expired acknowledgement and only then may the Agent delete the pending file. The Agent never deletes from its local clock alone. Until a signed committed/expired acknowledgement arrives, it retries with bounded exponential backoff and keeps the file `commit_pending`. If cloud commit succeeded but an acknowledgement was lost, every identical retry returns the same signed committed acknowledgement even after the nominal reservation deadline.

Browser loss at any point cannot orphan a permanent file. The browser polls the authenticated Hamhang artifact status and may request a fresh upload only while cloud state is `reserved`. The Agent removes incomplete pre-verification staging after one hour, but retains `commit_pending` files while retrying. Cloud cleanup marks truly uncommitted reservations `expired`; the Agent deletes the verified pending file only after receiving that Worker-signed expired acknowledgement.

The existing `GET /api/workflows/artifacts/:id` remains the canonical artifact download link. For `supabase` it preserves current behavior; for `lan_media` it reauthorizes the caller and returns a no-store short-lived redirect to an Agent download ticket.

### `workflow_review_scope`

- UUID primary key plus unique `(project_id, submission_id, artifact_id)`.
- Immutable `project_id`, `stage_id`, `submission_id`, `round_id`, `artifact_id`, and display `revision_number`.
- Lifecycle state: `pending`, `returned`, `superseded`, `approved`, or `closed`.
- Current event watermark and created/closed timestamps.

The scope lifecycle is updated by the same workflow transaction that returns, supersedes, approves, or closes the corresponding submission. The scope is the parent of every review table and is the unit for unread state, event ordering, snapshots, deltas, media tickets, and realtime subscriptions.

### `workflow_review_comment`

- UUID primary key and immutable `scope_id`.
- Optional `parent_id`; only one reply level is permitted.
- Actor ID plus recorded display-name snapshot.
- Plain-text body, anchored `at_ms`, optional `duration_ms`.
- Optional bounded annotation JSON.
- `complete`, `completed_by`, `completed_at`.
- `row_version`, `created_at`, `updated_at`, `deleted_at`, and monotonic scope-scoped `seq`.

Root comments require a valid non-negative anchor within the media duration. Replies inherit scope and cannot contain their own timeline anchor or annotation.

### Supporting tables

- `workflow_review_reaction(comment_id, actor_id, emoji, created_at)` with one reaction per actor/emoji.
- `workflow_review_mention(comment_id, mentioned_user_id)` validated against project identities.
- `workflow_review_attachment` with private-bucket storage metadata, uploader, verified hash/size/type, download disposition, and soft deletion. Reservation/completion mirrors the existing attested artifact pattern; abandoned objects are cleaned after 24 hours, and deleting/moderating content removes binary bytes immediately while retaining bounded metadata for the scope's audit lifetime.
- `workflow_review_read_cursor(scope_id, actor_id, last_seq, seen_at)` for per-user unread calculation.
- `workflow_review_event(scope_id, seq, ...)` as the append-only audit/delta ledger.
- `workflow_review_receipt(actor_id, request_id, fingerprint, response)` for idempotent retries.

Edits and deletes retain immutable event records. Deletion hides the body from normal clients, removes its attachments/reactions/mentions from normal responses, cannot be used as an approval blocker, and preserves the author, timestamp, reply continuity, and audit record. Deleting a root with replies leaves a tombstone. Reply deletion never changes root completion state.

### Database and RPC invariants

Review RPCs use `security definer`, an empty `search_path`, private-table revocation, authenticated-only grants, `require_planner_tab('w')`, and the existing workflow access helpers. Exact-key, size, Unicode, lifecycle, and scope validation occurs again inside the RPC; the Worker is not the only validation boundary.

The common mutation lock order is:

1. idempotency receipt row;
2. owning `workflow_project` row;
3. `workflow_review_scope` row;
4. affected comment/event rows.

Root create, root reopen, root soft-delete, completion, and final approve all follow this order. Approval checks the current scope while holding the project and scope locks, preventing a concurrent new/reopened blocker. Authorization is rechecked before returning an idempotent stored response, so a revoked user cannot replay an earlier request ID.

Bounded RPCs cover scope snapshot pages, event delta pages, comment mutations, read cursors, attachment metadata, LAN artifact reservation/finalization, and the workflow approval invariant. Media finalization additionally requires a Worker-only secret header analogous to the current storage completion boundary; a browser cannot call the public RPC with self-asserted Agent receipt fields.

## Authorization

The product labels map to existing authorization facts rather than new database roles:

- **Editor:** assignee of the scope's stage.
- **Decision reviewer:** user in a pending slot of the scope's review round, including an active substitute; this is the only reviewer state that may approve/return.
- **Returned-scope reviewer:** the reviewer whose slot rejected/returned that scope. This actor retains discussion and completion rights during rework; reviewers whose slots were merely cancelled do not.
- **Authorized project planner:** `wf_plans(project, member)`; this is an admin or the owning co-admin, not every member with a planner role.
- **Other project participant:** a user who passes `wf_access` only because of another configured/current stage role.

| Operation | Editor | Decision reviewer | Returned-scope reviewer | Authorized planner | Other participant |
| --- | --- | --- | --- | --- | --- |
| View, search, fields, playback, download | Yes | Yes | Yes while access remains | Yes | Yes while `wf_access` remains true |
| Create blocking root | No | Yes | No | Yes | No |
| Reply, react, mark read, attach to own reply | Yes | Yes | Yes during `returned` | Yes | No |
| Edit/delete own content | Yes | Yes | Yes during `returned` | Yes | Only existing own content while scope is writable |
| Complete/reopen root | No | Yes | Yes during `returned` | Yes | No |
| Moderate another person's content | No | No | No | Explicit audited action | No |
| Approve/return workflow | No | Yes | No | Only when also a decision reviewer | No |

A replaced original reviewer keeps only the rights granted by current `wf_access` plus editing existing own content while the scope is writable. Replacement does not preserve root, completion, or decision authority. A cancelled co-reviewer is not a returned-scope reviewer. Suspended/deleted users and users who no longer pass `wf_access` have no review or media-ticket access.

Lifecycle further narrows these rights:

| Scope state | Allowed changes |
| --- | --- |
| `pending` | Full role-matrix behavior; decision reviewer/planner may create blockers and complete/reopen. |
| `returned` | No new roots. Editor, the returned-scope reviewer, and planner may reply/react and edit their own content; the returned-scope reviewer/planner may complete/reopen while rework is discussed. Cancelled co-reviewers have view-only access unless another rule above grants more. |
| `superseded` | Read, search, playback, download, and copy link only. The new submission has a new scope. |
| `approved` | Read-only review history. |
| `closed` | Read-only; an authorized planner may use a separate audited moderation action for unsafe content. |

Only incomplete, non-deleted roots in the current `pending` scope block that submission's approval. Editor replies, prior/superseded scopes, and deleted tombstones never independently block. Mention targets must be active, non-deleted recorded project identities who still pass workflow access.

Authorization is rechecked for every mutation and media ticket. WebSocket connection state never grants permission by itself.

## API Shape

The Worker adds pre-submission LAN artifact routes:

- `POST /api/workflows/artifacts/lan/reserve`
- `POST /api/workflows/artifacts/:artifact/lan/upload-ticket`
- `GET /api/workflows/artifacts/:artifact/lan/status` (authenticated browser polling)
- `POST /api/internal/review-media/commit` (Agent-signed machine callback; no browser session)
- `POST /api/workflows/artifacts/:artifact/lan/delete-ticket` (authorized planner; closed project only)
- `POST /api/internal/review-media/delete` (Agent-signed deletion callback and Worker acknowledgement)
- existing `GET /api/workflows/artifacts/:artifact` authorizes and downloads either storage kind

It adds a bounded review module under the canonical workflow scope:

- `GET /api/workflows/:project/stages/:stage/submissions/:submission/review/:artifact`
- `GET .../review/:artifact/changes?after=<seq>&limit=<n>`
- `POST .../review/:artifact/comments`
- `GET .../review/:artifact/comments?ids=<comma-separated UUIDs>` (current-row hydration, maximum 200 IDs)
- `PATCH|DELETE .../review/:artifact/comments/:comment`
- `POST .../review/:artifact/comments/:comment/replies`
- `GET .../review/:artifact/comments/:comment/replies?cursor=<cursor>&limit=<n>`
- `PUT|DELETE .../comments/:comment/reactions/:emoji`
- `POST .../comments/:comment/attachments/reserve`
- `PUT /api/workflows/review-attachments/:attachment` (bounded bytes)
- `POST /api/workflows/review-attachments/:attachment/complete`
- `GET|DELETE /api/workflows/review-attachments/:attachment`
- `POST .../comments/:comment/moderate` (authorized planner, audited soft-delete/restore)
- `PATCH .../read-cursor`
- `POST .../media-ticket`
- existing `GET /api/sync?review_scope=<scope UUID>` (WebSocket upgrade after scope authorization)

Mutation bodies use exact-key validation, bounded Unicode text, UUID request IDs, and idempotent receipt semantics. The API never accepts author IDs, display names, completion actor IDs, project membership, or media paths from the browser as trusted values.

`review.html`, its scripts, and styles follow the existing Workflow asset model: they are public shells containing no user/project data, exposed only when the deployment passes the existing UAT/planner module guard by extending `isWorkflowAsset`. They do not add a new server-side page-login redirect. Every data, mutation, sync, ticket, attachment, and workflow API remains session-authenticated and origin-protected. Non-planner/non-UAT deployments do not expose the Review shell.

Snapshot requests accept bounded `sort`, `filters`, `q`, and stable cursor parameters. Responses are paged by root comment and include at most three reply previews per root; replies have their own 20-row cursor endpoint. Every serialized snapshot/delta response is database-bounded to at most 4 MiB before the Worker reads it.

Delta responses contain compact `{ events, next_seq, current_seq, has_more }`; events carry only scope sequence, entity IDs, operation, and row version—never bodies, annotations, attachment contents, or historical values. The client batches up to 200 affected IDs through the current-row hydration endpoint, which returns each authorized current row or redacted tombstone with parent/root IDs and stays under the 4 MiB ceiling. The normal audit/delta RPC never exposes prior or deleted bodies. Clients follow pages until `next_seq = current_seq`. UAT events are retained for the life of the review scope; an invalid cursor requires a full snapshot rather than silently skipping data.

Attachment reservation/completion uses a private review bucket and attested hash/size/type. Binary bytes are deleted immediately when the attachment/comment is deleted or moderated; only hash, size, MIME, actor, timestamps, and the audit event remain for the scope's lifetime. The total retained attachment bytes per scope are capped below.

Background cleanup is owned by a new `uat-review-cleanup` Supabase Edge Function, following the existing `uat-accounts` privileged-function pattern. The service-role credential remains inside Supabase. The Cloudflare scheduled handler calls it with a dedicated rotated cron secret; the function expires uncommitted LAN reservation rows, deletes uncompleted private review-attachment objects older than 24 hours, and reports bounded retryable results. It is idempotent, records failures for the next daily run, and never accepts a user-supplied project/artifact deletion target.

## Realtime and Concurrency

- Postgres is authoritative; the WebSocket transports invalidation only.
- Every committed review mutation produces a monotonically ordered review-scope event.
- The existing environment-wide Durable Object remains the only sync hub. A review-page connection carries one scope ID in its server-created socket attachment after the Worker proves access. General planner/task sockets carry no review scope.
- Review invalidation selects only sockets with the matching scope attachment and sends `{ type: 'invalidate', areas: ['review'], watermark }`. No project title, comment content, user token, or media locator is sent.
- Logout/session revocation still disconnects centrally by session ID; account/access changes still disconnect centrally by user ID. No registry or project-hub fan-out is introduced.
- Access-changing workflow mutations return a trusted `revoked_review_user_ids` list computed after commit. For reviewer replacement this contains the displaced actor only when that actor no longer passes `wf_access`; the Worker immediately calls `hub.disconnect({ userIds })`. The list is server-produced and is never accepted from the browser.
- `sync-notifications.mjs` gains an explicit committed-review notifier rather than trusting a generic client path/data allowlist. `auto-refresh.js` accepts the `review` area and an authorized scope query while preserving current visibility, edit guard, reconnect, and polling behavior.
- Optimistic UI updates carry a request UUID. Duplicate identical retries return the saved result; a reused UUID with different content is rejected.
- Delta reads reconcile missed or reordered notifications in pages. Comment edits use expected `row_version` and return `409` on stale writes.
- Completion and workflow approval checks occur under database locks so approval cannot race an incomplete/reopened comment.
- A dropped realtime service never invalidates a committed save; polling and manual retry recover.

## Media Security and Failure Handling

### Agent protocol

The Media Agent exposes only:

- `PUT /v1/artifacts/:artifact/source` for a ticketed streaming upload;
- `GET|HEAD /v1/artifacts/:artifact/playback` for ticketed range playback;
- `GET|HEAD /v1/artifacts/:artifact/poster` for the generated poster;
- `GET|HEAD /v1/artifacts/:artifact/download` for the verified source;
- `DELETE /v1/artifacts/:artifact/source` for a single-use closed-project deletion ticket and signed deletion receipt;
- `OPTIONS` for exact CORS/PNA preflight.

Tickets use versioned canonical bytes and a key ID. Upload, playback, poster, download, and delete purposes are not interchangeable. Tickets bind the HTTP method, Agent ID, artifact ID, authenticated user ID, purpose, exact byte/rendition constraints, nonce, not-before, and expiry.

Two independently rotated directional secrets are used: Worker-to-Agent ticket/acknowledgement verification and Agent-to-Worker receipt/callback verification. Verification is constant-time. Upload admission is single-use and persists its nonce before body acceptance; playback/poster tickets permit the multiple range requests a media element requires. Default admission windows are 15 minutes for upload start, 30 minutes for playback/poster, and 5 minutes for download/delete. An admitted upload may stream for up to four hours but cannot be restarted with the consumed nonce.

The Agent stores its artifact registry, pending callbacks, signed receipts/acknowledgements, reservation expiry, file identity, and consumed nonces in local SQLite so restart does not reopen a ticket or lose recovery state. Incomplete pre-verification staging is removed after one hour; `commit_pending` files persist until a Worker-signed committed or expired acknowledgement resolves them; committed files are never garbage-collected automatically. To reclaim committed space, an authorized planner requests a deletion ticket only after the project is closed and invokes the Agent `DELETE`. The Agent persists the deletion receipt and retries the signed machine callback until Hamhang acknowledges `media_deleted_at`. Cloud metadata, comments, and audit history remain, while playback/download show “media removed from LAN.” An active or merely superseded revision in an open project cannot be pruned.

### Media validation and immutable serving

- This UAT accepts one `video/mp4` source per submission, H.264 video, optional AAC audio, constant frame rate up to 120 fps, at most 3840x2160, four hours, and 2 GiB.
- FFprobe/FFmpeg run as untrusted-media subprocesses with bounded output, a 30-second probe limit, a 60-second poster/remux limit, no network protocols, and at most one inspection job at a time.
- If needed, the Agent produces a fast-start playback copy with stream copy only; it does not transcode quality variants in this UAT. The quality menu therefore shows the honest available source/playback resolution rather than fake choices.
- Source timecode is zero-based and calculated from the verified rational constant frame rate. Variable-frame-rate and unsupported-codec sources fail before workflow submission with an actionable export requirement.
- Uploads stream to an explicit staging directory, enforce declared and absolute size limits, hash during streaming, inspect after close, and atomically publish only a verified file.
- Playback opens an immutable file descriptor and validates the persisted size/file identity. If startup reconciliation detects inode/file-ID, size, mtime, or hash drift, the artifact is quarantined until reverified. It is not rehashed on every byte range.
- Filenames are display metadata only and never participate in local path construction.

### Browser boundary

The Agent has a configured HTTPS origin with a certificate trusted by every UAT device. Office DNS resolves that hostname to the LAN host. This DNS/certificate rollout is a prerequisite; IP-address HTTP and click-through certificate warnings are not accepted.

CORS returns only the configured Hamhang UAT origin, never `*`, with no credentials; includes `Vary` for Origin, requested headers, and Private Network Access; permits only `GET`, `HEAD`, `POST`, `PUT`, `DELETE`, and `OPTIONS`; and exposes only `Accept-Ranges`, `Content-Range`, `Content-Length`, and `ETag`. `OPTIONS` never validates or consumes a ticket. Private Network Access is allowed only for the configured origin.

The Review page's CSP adds exactly the configured Agent origin to `connect-src`, `media-src`, and `img-src`; other workflow pages retain the current policy. Query-bearing playback/download URLs use `Referrer-Policy: no-referrer`, `Cache-Control: no-store`, and short TTLs. Hamhang cookies and credentials are never sent to the Media Agent.

The operator sees actionable states for Agent offline, certificate/DNS not trusted, upload interrupted, media quarantined/changed, unsupported codec/VFR, disk quota reached, ticket expired, and permission revoked.

## Enforced Limits

| Resource | UAT limit |
| --- | --- |
| Reviewable LAN videos | 1 per submission; supporting non-video artifacts keep existing limit |
| Video source | MP4 H.264, optional AAC, CFR <=120 fps, <=3840x2160, <=4 h, <=2 GiB |
| Agent storage | configurable 50 GiB default; reject a new upload below 5 GiB free; 2 concurrent uploads |
| Root threads | 200 per review scope |
| Replies | 50 per root |
| Comment body | 2,000 Unicode code points |
| Mentions / hashtags | 20 each per comment |
| Annotation | 128 KiB JSON, 5,000 normalized points/shapes |
| Reactions | 8 per actor per comment; 50 distinct reaction rows per comment |
| Comment attachments | 5 per comment, 20 MiB each, 50 MiB/comment and 500 MiB/scope; PDF/JPEG/PNG/WebP/plain text |
| Snapshot page | 25 root threads, at most 3 reply previews/root, serialized response <=4 MiB |
| Reply page | 20 replies, serialized response <=4 MiB |
| Delta page | 200 compact events and <=4 MiB; clients follow `has_more` |
| Search | 200-character query; current scope only |

Limits are enforced in both Worker and database RPCs. Upload/disk/concurrency limits are additionally enforced by the Media Agent. Review events are retained for the lifetime of the UAT scope; normal comment snapshots remain paginated.

## Accessibility and Responsive Behavior

- All controls have accessible names, visible focus, minimum practical hit targets, and keyboard equivalents.
- Tabs, menus, filters, marker selection, annotation tools, and dialogs implement expected arrow/Escape/Home/End behavior.
- Status changes use restrained live regions; video time updates do not continuously spam assistive technology.
- Color is never the only author, completion, unread, or selected-state cue.
- At small widths the review inspector becomes a non-modal bottom drawer; the composer remains reachable without covering the active text field.
- Thai and English content wrap safely; user content and filenames cannot create horizontal page overflow.

## Scope Boundaries

Included in this design:

- Integrated video submission, LAN storage/streaming, Review workbench, comments, replies, mentions, hashtags, reactions, annotations, attachments, filters, unread state, realtime, Fields, download, and workflow decisions.
- Existing Hamhang accounts, project access, reviewer roles, revision history, and audit identity.
- Local/LAN UAT operator setup and automated tests.

Excluded from this design:

- Public external review links, guest identities, invitations, email notifications, and Frame.io integration.
- Copying Frame.io branding, proprietary icons, real commenter identities/content, or private implementation details.
- Internet delivery of LAN media, CDN distribution, DRM, watermarking, speech transcription, and AI-generated review notes.
- General-purpose video editing or rendering beyond review renditions/posters.

## Test Strategy

### Database

- Access matrix for Editor, assigned Creative Lead, substitute, planner, unrelated user, suspended user, and closed project.
- Cross-project/stage/submission/round/artifact substitution attempts fail closed, including an artifact that is submitted elsewhere in the same project.
- Comment lifecycle, reply depth, edits, soft delete, completion permissions, unread cursor, mentions, reactions, attachment visibility, event ordering, idempotency, stale conflicts, and approval race.
- Returned, superseded, approved, and closed scope transitions enforce the lifecycle matrix; prior submissions never block current approval.
- Every approve vote enforces blockers; compact delta/audit responses never reveal deleted or historical bodies and stay below the serialized response ceiling.

### Worker/API

- Existing session/origin protection on every route.
- Exact bounded inputs and safe error mapping.
- Media ticket scope/expiry/signature, Media Agent receipt verification, and no path disclosure.
- Environment-hub review-scope authorization, targeted invalidation, central session/user revocation, and polling fallback.
- Existing workflow commands and non-video artifact behavior remain compatible.
- Every MP4 takes the LAN reservation flow, WebM/second-video submissions fail before reservation, and non-video submissions preserve the existing Supabase flow.
- `/review.html` and all review assets follow the existing public-shell UAT/planner deployment guard; non-planner deployments do not expose them and every API remains authenticated.
- Existing artifact links preserve Supabase downloads and reauthorize/redirect LAN downloads correctly.
- Scheduled cleanup authenticates only to `uat-review-cleanup`, removes both database reservations and private Storage bytes idempotently, and retries bounded failures without exposing a service-role credential to the Worker/browser.

### Media Agent

- Streaming upload without buffering the whole file, fresh-nonce retry after an interrupted stream, one-active-stream conflicts, reservation expiry/cleanup, Agent callback retry and loss between callback/acknowledgement, first-receipt identity freeze, size/hash verification, bounded FFprobe/remux/poster work, atomic publish, ticket replay rejection across restart, origin/PNA handling, `HEAD`, full/ranged playback, invalid ranges, quarantined changed media, authorized download/deletion, disk/concurrency limits, and registry persistence.

### Browser UAT

- Editor uploads a real draft and submits it.
- Creative Lead opens the submitted revision, plays/seeks, creates an annotated timecoded thread, mentions the Editor, attaches a file, and returns the work.
- Editor receives realtime invalidation, replies from another LAN device, and sees the correct author/unread state.
- Creative Lead completes feedback, approves after all incomplete threads are cleared, refreshes/reconnects, and retains state.
- Filters, sorts, search, copy links, player menus, keyboard controls, Fields, download, revision switching, mobile drawer, and offline/error states.

### Visual gate

- Desktop comparison at 1440x900 against the studied reference structure.
- Narrow/phone checks at the documented breakpoints.
- Hallmark study route recorded as `studied-DNA`, with Hamhang branding and no copied assets.

## Delivery Sequence

1. Database review model, authorization RPCs, approval invariant, and privileged cleanup Edge Function.
2. Worker review API, signed media tickets, Agent callback acknowledgements, scheduled cleanup caller, and review-scoped realtime invalidation.
3. LAN Media Agent upload, verification, metadata, range streaming, and operator setup.
4. Workflow submission integration and Review links/actions.
5. Review workbench parity: player/timeline, inspector, composer, filters, actions, annotations, Fields, and responsive states.
6. Cross-device LAN UAT, security regression, visual comparison, and full repository verification.

Each slice ships behind the existing UAT environment boundary. No production deployment is part of this Local UAT implementation.

## Approval Criteria

The design is ready for implementation when the product owner confirms:

1. the hybrid Hamhang control plane + LAN Media Agent topology;
2. exactly one reviewable LAN video per submission, with MP4/H.264/CFR/2 GiB/4-hour UAT limits;
3. every approve vote is blocked only by incomplete roots on the current submission; prior submissions do not block;
4. the lifecycle and role matrix, especially that Editors can reply but cannot create blockers/complete feedback, and only the reviewer who returned a scope retains returned-scope review authority;
5. the existing environment-wide realtime hub with server-attached review scopes;
6. the trusted office DNS + HTTPS certificate prerequisite for the Media Agent;
7. the Review page feature contract and LAN-only video boundary;
8. LAN video bytes are retained until an authorized planner explicitly prunes them after project closure; review metadata remains afterward.
