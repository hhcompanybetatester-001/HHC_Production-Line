# Production Line Local UAT and Hamhang Hub Design

## Intent

Complete the verified Production Line work in one isolated Local UAT, keep the source application authoritative for assignments and business actions, and expose the same current work to Hamhang Hub without widening access. The normal Production Line pages and the real Hub pages are the acceptance paths; standalone previews and archived adapter spikes are evidence only.

## Goals

- Base all work on clean commit `5a53a4f`, which already contains Planner persistence, workflow templates/KPI, project approvals, and integrated LAN video review.
- Compose the accepted Single Line behavior from `23651af` with the later video-review code and test exact-stage behavior when dependency branches run concurrently.
- Add a backend-only Production source contract for Hub using the caller's existing Supabase access token as the per-person bearer. Never accept an actor id supplied by the browser.
- Return one canonical descriptor on list, detail, Home, My Tasks, and Calendar paths. Recheck current assignment on detail, launch, and launch redemption.
- Preserve source completion (`done`) independently from the person's checklist (`myChecked`). Hub remains read-only.
- Prove Local UAT through the normal Worker, Supabase/PGlite-backed rules, authenticated sessions, Planner persistence/restart, workflow actions, KPI, LAN media, and a separate Hub origin.

## Non-goals and guarded work

- No Production deployment, Hosted UAT mutation, real organization data, real Google Drive/Frame.io credentials, or permission changes.
- Do not merge the dirty Inventory Hold pilot until Inventory publishes its current loopback contract. Its existing worktree is preserved unchanged.
- Do not enable the untracked Hosted Footage Drive migration. Its `backend` model conflicts with the integrated review `storage_kind` model and it lacks a Worker/UI transport and hosted credential. Local UAT uses the integrated private LAN media agent with synthetic MP4 data.
- Do not claim the controlled-clock Planner test is the outstanding genuine `yai-uat` two-hour soak.
- Do not expand no-code template policy for dependency/video fields in this round; existing published templates remain immutable.

## Approaches considered

### Chosen: compose from the newest clean source baseline

Create an isolated branch from `5a53a4f`, cherry-pick `23651af`, resolve the three overlapping implementation files deliberately, and add the Hub boundary as a focused Worker module. This preserves verified history, keeps migrations ordered, and makes every compatibility decision testable.

### Rejected: rebuild from `57dec82`

This would discard the verified Planner, workflow, KPI, no-code, and review work already present in descendants and recreate avoidable risk.

### Rejected: connect Hub to mock fixtures or `/api/tasks?active=1`

Hub's `PL-201`/`PL-202` fixtures are not source data. The broad task endpoint is optimized for the native UI and personal checklist state; it does not include actionable workflow work/review/extension items and is not a sufficient authority for launch.

## Current file-level architecture

| Boundary | Source-owned files | Responsibility |
|---|---|---|
| Browser shell and identity | `public/index.html`, `public/api.js`, `public/home.js`, `worker.mjs` | Same-origin session cookie, profile, normal Home/My Tasks entry |
| Native tasks | `public/my-tasks.js`, `public/task-home.js`, `supabase/migrations/20261115135741_uat_personal_tasks_completed_history.sql` | General/Planner/personal task projection, source done, private checklist, history |
| Workflow | `public/workflows.html`, `public/workflows.js`, `public/workflow-inbox.js`, `workflow-api.mjs`, workflow migrations | Assignment, exact stage, submission, review, extensions, closeout, KPI events |
| Planner | `public/planner.html`, `public/planner-connection.js`, `worker-entry.mjs`, `sync-hub.mjs` | Versioned window reads/writes and invalidation; database remains durable source |
| Review media | `public/review.html`, `review-api.mjs`, `review-media-*.mjs`, `tools/review-media-agent.mjs`, review migrations | Private scoped review comments, decisions, signed LAN media tickets and bytes |
| Bundling | `tools/bundle-planner-deployment.mjs`, `worker-entry.mjs`, Wrangler configs | Explicit asset/module allowlist; every new Worker import must be copied |
| Hub source | new `hub-source-api.mjs`, Worker routes, `sync-hub.mjs` launch exchange | Backend bearer validation, task projection, single-use launch and redemption |

## Hub source contract

All source endpoints require `Authorization: Bearer <Supabase access token>`. The token is held by the Hub backend and resolves the exact active Production Line member through the existing `uat_profile` path. Cookie sessions and browser-supplied actor headers are not accepted for these endpoints.

- `GET /api/hub/tasks?view=active|completed&page=N`
- `GET /api/hub/tasks/:encodedId`
- `POST /api/hub/tasks/:encodedId/launch` with an empty body
- `GET /hub/task/launch/:one-time-code` for browser redemption

List envelope:

```json
{"view":"active","page":1,"pageSize":50,"total":2,"hasMore":false,"items":[]}
```

Descriptor fields use camelCase: `id`, `source`, `title`, `description`, `assignedBy`, `assignedAt`, `dueAt`, `plannedOn`, `done`, `myChecked`, `myCheckedAt`, `status`, `completedAt`, `canReopen`. `revision` and `updatedAt` are emitted only when the source owns real values. Null is explicit for missing nullable data. Titles are capped at 240 characters, descriptions at 2,048, assigner labels at 160, and IDs at 256 ASCII characters.

Native task IDs stay exact. Workflow IDs are typed and stable:

- `workflow:work:<project-uuid>:<stage-uuid>`
- `workflow:review:<round-uuid>:<slot-uuid>`
- `workflow:extension:<extension-uuid>`

Notifications are never tasks. Workflow list/detail uses only current actionable assignments. Completed history is returned only where the existing source authorizes it; reassigned items disappear for the former actor.

## Launch security

The source verifies the backend bearer and current assignment, creates a cryptographically random code, and stores only the actor id plus exact task scope in private Durable Object storage for at most 60 seconds. The bearer is never stored and the URL contains only the code.

Redemption never creates or upgrades a Production Line session. If the browser already has a normal Production Line session for the same actor, the source repeats the exact assignment check, consumes the code, and redirects to the authoritative deep link. Without a session it redirects to the normal login page with the opaque code as a short-lived return target; after ordinary login the browser retries redemption. A different signed-in actor receives a denial and is never switched silently. The code cannot authorize any other page or API.

## UI and media boundaries

- Single Line inline actions stay on My Tasks for text/file work.
- A stage requiring integrated LAN video review links to the canonical Review workbench rather than duplicating upload/review logic in the inline card.
- Review media origin is added to CSP only for the review document. Ordinary pages and static assets retain the tighter default CSP.
- Review return keeps the selected root comment as structured audit data; it is not appended to free text as the only relationship.

## Local UAT topology

- Production Line Worker: `http://127.0.0.1:56420`
- Hub: `http://localhost:56419`
- Reserved supporting ports: `56421-56431`
- Keep the two loopback hostnames distinct: session cookies are scoped by hostname, not port, so using `127.0.0.1` for both apps would send the Production Line cookie to Hub requests.
- Use an isolated Supabase project and ports in that reserved range; do not stop or reuse the unrelated O83 stack on `55321-55324`.
- Mock source identities map two Hub accounts to two distinct Production Line sessions; a third Hub account has no Production binding and must receive 403/404 without fallback fixtures.
- Synthetic local MP4 data and local-only storage are permitted. No real footage, shared drive, or hosted media identity is used.

## Acceptance

1. Native and workflow tasks appear once in Hub with identical IDs on Home, My Tasks, and Calendar.
2. Reassignment removes list/detail/launch access from the old actor and grants it to the new actor.
3. Personal checklist changes do not mutate source completion or masquerade as approval.
4. A one-time launch opens the correct normal Production Line page only after an existing or freshly completed normal login for the same actor; it is single-use and expires.
5. Single Line dependency stages can be active in parallel; exact-stage submit/review/extension behavior survives the Frame.io changes.
6. Video-required work reaches the integrated review path, poster/media renders, ordinary pages do not receive the LAN media CSP origin, and an outsider is denied.
7. Planner state survives process restart; workflow/KPI and bundle/full tests pass from the combined checkout.
8. Local UAT evidence clearly names simulated components and lists Hosted/Prod gates.
