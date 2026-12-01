# Project approval workflow — UAT release and audit

Implemented and released on **UAT only**, 24 November 2026 at 22:05:51 Asia/Bangkok. The final authenticated live run passed at 22:07:17. Production was inspected read-only and was not deployed or migrated. No shared branch was merged.

- [Open UAT workflows](https://hhc-production-line.hhcompanybetatester.workers.dev/workflows.html) after normal login; the workspace is also linked from Planner and My Task.
- [Published source branch](https://github.com/hhcompanybetatester-001/HHC_Production-Line/tree/feat/approval-workflow-uat).
- Runtime implementation commit: c9c0ad381d24ea76282ab1d8b79fc0704db2f0f9. The subsequent release-record commit changes documentation and aligns the SQL filename with the hosted migration version; runtime bytes are unchanged.
- Binding requirements: [original brief](../superpowers/specs/2026-11-24-project-approval-workflow-brief.md), [design and confirmed decisions](../superpowers/specs/2026-11-24-project-approval-workflow-design.md), [API/data contract](../workflow-v1-contract.md), [completed plan](../superpowers/plans/2026-11-24-project-approval-workflow.md).

## Delivered behavior

An authorized project planner can configure a draft with ordered stages, briefs, deliverables, named contributors, single or parallel required reviewers, optional backups, work/review deadlines, weights and minimum intervals. Preview shows suggested offsets and preserves manual dates. Starting validates the full plan, freezes its structure, approval rules and baseline, then activates exactly one first assignment.

My Task includes a separate workflow inbox. Submission retains an immutable text/file/link snapshot and opens a review round. All required reviewers must approve the same revision. A return requires a reason and immediately restores the same contributor task; resubmission creates a new revision and requires fresh votes. The last approval routes to the next named contributor once, with access to the exact evidence. Final approval closes the project.

Scoped planners may manually replace a pending reviewer with a reason. Existing approvals remain valid; the original reviewer immediately loses authority over the replaced request. A substitute cannot occupy two current required slots. Shared standby reviewers may be configured, but cannot be activated into conflicting slots. Overdue/unavailable review produces an in-app alert without bypassing approval.

Contributors can record blockers and request an extension at any assigned stage. Pending/rejected requests leave dates unchanged. Approval validates an explicit revised downstream plan; a changed final delivery date requires explicit confirmation. Baseline dates and the deadline attached to each submission remain in history. A pending extension becomes superseded if that stage is delivered first.

The owner view separates first submission, accepted revision, reviewer waiting time, upstream waiting time, handoff and final gate closure. It includes append-only history, returns, substitutions, extensions and actual date changes. Repeated report exports read the same stored information without adding events.

**Confirmed defaults:** calendar days and 23:59 Asia/Bangkok. Only system Admin can change the scheduling defaults through the UI. Existing active projects retain their published policy; new defaults apply to new drafts. The supported working-day/holiday option is also validated in controlled SQL tests.

## Roles and permission audit

| Identity / capability | Result |
| --- | --- |
| Existing system Admin | Global workflow oversight and no-code scheduling defaults |
| Existing Co-Admin, system_role=co_admin with eligible Planner/Work access | Create own projects and plan projects explicitly within scope; no promotion to global Planner administrator |
| Ordinary eligible team member | Act only as a current assigned contributor/reviewer; cannot create or edit a flow through direct API/RPC calls |
| Required reviewer | Decide only the pending slot for the current submitted round; no self-review |
| Replaced or stale reviewer | Cannot decide the replaced/closed round; unrelated participation and immutable history remain |
| Project outsider or anonymous caller | No private project details, report or evidence download |
| Creative Lead, Team Lead, Music and other business labels | Remain named people/business labels; no new global privilege roles |

All participants must remain active and have current eligible Planner/Work access. Identity labels needed for historical events survive later deactivation. Five new private tables have RLS enabled and no direct anon/authenticated SELECT grant. Ten narrow public RPCs require authentication and validate role, project scope, actor, stage and current version. None grants EXECUTE to anon.

Commands use a PostgreSQL row lock, expected project version and actor/request UUID deduplication. Replaying an already committed command returns its receipt; reusing the key for changed content is rejected. Stale conflicting writes reload current state rather than silently overwriting it.

## Evidence and implementation boundaries

Private bucket uat-workflow-artifacts accepts retained files up to **20 MiB each**. Paths use project/artifact UUIDs. The Worker reads uploaded bytes back and verifies size, SHA-256 and normalized MIME before a server-only completion call. Browser callers cannot mark their own upload trusted. No broad sharing, overwrite or public bucket was introduced; the existing server-only worker key is reused without publishing it.

Mutable external links require an uploaded retained snapshot. Each handoff can open the exact approved file, including an older revision after a later upload. A downloaded HTML report links back through an authenticated same-site project page before downloading evidence, retaining the existing Strict cookie policy.

The downloadable report is escaped, printable **HTML** with Bangkok timestamps and exact submitted text. The browser can save it as PDF; a server PDF renderer is not included. Date-only deadlines are not shifted through UTC conversion.

Draft and Admin-settings conflicts use a three-way merge: disjoint changes survive; overlapping fields or stage structure require an explicit choice. A lost successful file-submit response retains the verified file IDs and stable request payload so retry does not re-upload or duplicate an assignment. Inbox polling pauses while draft/action state needs protection.

### Practical V1 limits

- Serialized project detail/history is capped at 6 MiB UTF-8. Commands larger than 8 KiB stop adding large content once detail reaches 4 MiB, reserving approximately 2 MiB for short file-based submissions, votes and closure. Owner warning starts at 4 MiB. No history is silently truncated. A project that reaches the hard limit needs a capacity/pagination upgrade before more events can be stored.
- Lists page through at most 50 projects using a stable UUID cursor. Inbox text previews are bounded; each project's latest 20 notification previews link to full stored history. Full project evidence/history remains accessible within the project limit.
- Approval is parallel and all-required. Sequential review, live stage/rule restructuring, skip-review routes and automatic timeout approval are outside this release.
- Workflow tasks use a separate inbox; existing legacy Planner Work, calendar projection, exports and Google Drive configuration are preserved. No Google Calendar/Tasks mirroring, Windows remote access, Cash or PEAK work is included.

## Test results

| Layer | Observed result | Evidence |
| --- | --- | --- |
| Pre-change regression baseline | 214/214 pass | baseline-test.log |
| Final full Node/PGlite suite | **265/265 pass**, zero failures/skips; 72.621 s | review-fixed-full-suite.log |
| Local actual Worker + browser + real SQL fixture | **9/9 scenarios**, zero JavaScript errors | local-browser-results.json; review-fixed-browser.log |
| Hosted UAT with genuine login, PostgreSQL and private Storage | **7/7 scenario groups pass** | live-results.json; live-run.log |
| Hosted QA cleanup/preservation | Seven accounts inactive plus original-account/Work preservation check: **8 checks pass** | live-results.json cleanup; final read-only SQL |
| Published asset attestation | **29/29 exact SHA-256 matches**; new Prod page returns 404 | asset-attestation.json |

Evidence files are local, ignored artifacts under .wrangler/project-workflow/. Executable local/live check helpers and regression tests are committed. Test helpers require an explicit live --run flag and environment-provided credentials; no credentials are included in this report.

### Coverage matrix

L = controlled real PostgreSQL-compatible SQL fixture and/or local browser/API tests. U = actual hosted UAT through genuine account sessions. Controlled cases are not described as hosted observations.

| Requirement / failure case | L | U / observed outcome |
| --- | --- | --- |
| Co-Admin scope, ordinary-team denial, outsider denial | Pass | Seven genuine QA identities; direct calls denied outside scope |
| Admin-only no-code defaults | Read/write and non-Admin rejection pass | Actual defaults read as calendar/23:59; Co-Admin context cannot edit. Hosted Admin settings were not changed |
| Stage add/remove/order, required fields, distinct reviewers, no self-review | Pass | Valid three-stage plan and invalid author/team requests checked; UI editor exercised locally |
| Suggested offsets 2,3,6,8,9,10; final date pinned | Pass | Hosted preview matches fixture |
| Short windows, rounding, manual overrides, holidays, Thai boundary | Pass | Hosted real dates used; exhaustive edge cases controlled |
| Start/retry creates one first task, no early successor | Pass | Pass |
| Private upload size/hash/MIME, no overwrite, outsider file access | Pass | Genuine upload/readback; wrong-MIME completion rejected, client attestation 403, untrusted submit 400, outsider download 403 |
| Parallel wait, return, same author task, fresh v2 approvals | Pass | Pass; stale v1 vote 409 |
| Replacement preserves prior approvals and revokes old pending slot | Pass | Genuine pending replacement; old reviewer 403; backup completes same revision |
| Shared backup conflict and deactivated identity history | Pass | Exact historical names remain after seven QA accounts are deactivated |
| Overdue/no available backup in-app notice, no auto-forward | Pass | Controlled clock/eligibility coverage; no wall-clock overdue wait on hosted UAT |
| Last-approval idempotency and exact downstream evidence | Pass | One handoff; successor downloads exact v1 and v2 bytes in own session |
| Concurrent real approvals | Fixture checks serialized state protection | Independent hosted PostgreSQL requests return 200 and 409; remaining approval retry closes once |
| Approval versus reviewer replacement | Controlled outcomes | Actual hosted winner: approval 200, replacement 409; no duplicate closure. The opposite winner was not observed in that hosted race |
| Draft/settings conflict merge; successful submit response lost | Regression pass | Controlled fault injection; not a simulated production outage |
| Non-Plot blocker/extension, pending/rejection notifications | Pass | Pass; dates unchanged until approval |
| Incomplete revised schedule/final-date confirmation conflicts | Pass | Invalid proposals 400; explicit downstream/final changes accepted |
| Upstream dates protected, baseline and submit commitment retained | Pass | Pass; four actual milestone date changes recorded separately |
| Final return/resubmit and accepted time versus gate closure | Pass | Pass; final revision closes once |
| Reload, new browser/session, two-hour persistence | Reload/new context plus **controlled +2 h clock**, pass | Fresh real login pass; no actual two-hour hosted soak was performed |
| Owner history, exact text, report consistency and repeat export | Pass | 24 events, stable repeated report; downloaded file:// report reaches exact v2 evidence through authenticated same-site page |
| Mobile layout and browser errors | Chromium 390 px pass | Chromium 390 px pass; zero captured JS errors |
| Large inbox and aggregate quota | 34 valid ~245 KiB briefs paged to <512 KiB list; hard/soft limit regressions pass | Hosted near-limit load was not attempted |
| Existing Planner/Work and Production isolation | Regression/route gates pass | Original state fingerprints unchanged; Prod Worker/schema unchanged; new Prod page 404 |

No Safari/Firefox, physical-device/screen-reader audit, sustained concurrency soak, concurrent 20 MiB video uploads or codec playback matrix was performed. Private file checks use small deterministic synthetic bytes. These passing tests do not establish the cause or repair of the earlier unnamed yai disappearing-task incident.

## Independent review and fixes

Design, database, API and final integrated reviews completed. Significant findings were fixed and rerun before deployment:

1. A browser could otherwise claim an uploaded artifact was verified: completion now requires server attestation, byte readback and existing worker-secret verification.
2. Pending substitutions could have granted broader scope or mishandled shared backups: current project/stage eligibility and distinct active slots are enforced.
3. Timestamp/MIME handling and growing aggregate responses required bounds: timezone rendering, MIME checks, explicit quotas and paging now have regressions.
4. Reloading a stale draft/settings edit could lose local work: three-way merge preserves unrelated changes and blocks ambiguous overlaps.
5. Retrying a committed file submission after a lost acknowledgement could reserve again and fail: verified artifacts and command identity are retained for safe receipt replay.
6. Deactivation could erase historical display names: identity snapshots are retained with the project.
7. Unbounded inboxes could exceed the existing 8 MiB response boundary: stable paging and bounded previews retain access to full records.
8. Text-only report evidence lacked the submitted body: exact escaped submission text is now included.

The final integrated review's significant findings are resolved. Explicit product limits above remain disclosed. Local helpers and logs from earlier failing development runs remain ignored; the final passing logs are named in the results table.

## Hosted data and Production preservation

| Check | Before and after this release |
| --- | --- |
| UAT legacy Planner | version69; Work count14; Work MD5 75ef81a502a3feb6a3527145bde25860 |
| UAT full legacy state | MD5 e132bc2b2398fce49573e4a8726fdac4; identical |
| Original UAT accounts | Fingerprint unchanged; no original account disabled |
| Production Planner | version339; Work count27; Work MD5 8f86a567f56b002da9109b9363e9794c |
| Production full state | MD5 78364217f6d60b9ccf55b62eb553da05; identical |
| Production schema | 26 migrations; zero workflow tables; unchanged |
| Worker bindings/settings | UAT13 / Prod9 binding definitions unchanged; no secret rotation |

Seven synthetic QA accounts were soft-deleted/deactivated; zero remain active. Three clearly labelled QA-WF-eb7880fa36 projects are **closed** and retained with immutable history for owner inspection:

- [Reviewed closeout](https://hhc-production-line.hhcompanybetatester.workers.dev/workflows.html?project=1e580e5c-470c-419b-b15d-d1cbe44b69c4): version20, 24 events, two rework rounds, one approved and one rejected extension, one reviewer replacement, four milestone date changes.
- Native concurrent approvals: 1600ffc8-132f-44c3-9a71-0c05f9b29582, version5.
- Approval/replacement race: e135e8d1-f7f7-43eb-ad84-43e91617bb21, version5.

Three small private QA objects remain: two attested submitted evidence files and one deliberately wrong-MIME, unsubmitted negative-test object. They contain synthetic test content. They are retained for audit, not live assignments; no submitted evidence/history was destroyed during cleanup.

## Database advisories

Advisories were checked before and after. They are not all zero. No unrelated access-policy/auth changes were made to hide warnings.

| Advisory | Before → after | Assessment / remediation reference |
| --- | --- | --- |
| RLS enabled without policy, INFO | 19 → 24 | Five new private RPC-only tables intentionally deny direct access; scoped definer RPCs are the entry point. [Linter explanation](https://supabase.com/docs/guides/database/database-linter?lint=0008_rls_enabled_no_policy) |
| anon SECURITY DEFINER executable, WARN | 5 → 5 | Existing functions; no new workflow RPC executable by anon. [Audit grants](https://supabase.com/docs/guides/database/database-linter?lint=0028_anon_security_definer_function_executable) |
| authenticated SECURITY DEFINER executable, WARN | 31 → 41 | Ten new scoped RPCs intentionally access private tables; actor/project/role/version checks and direct-call denial are tested. [Audit function scope](https://supabase.com/docs/guides/database/database-linter?lint=0029_authenticated_security_definer_function_executable) |
| Leaked-password protection, WARN | 1 → 1 | Existing Auth configuration, unchanged. [Password protection](https://supabase.com/docs/guides/auth/password-security#password-strength-and-leaked-password-protection) |
| Unindexed foreign key, INFO | 1 → 1 | Existing general_task.assigned_by_id, outside new workflow. [Index guidance](https://supabase.com/docs/guides/database/database-linter?lint=0001_unindexed_foreign_keys) |
| Unused index, INFO | 1 → 1 | Existing Google Calendar pending index. [Index usage guidance](https://supabase.com/docs/guides/database/database-linter?lint=0005_unused_index) |
| Health | Empty → empty | No health advisory returned |

## Deployment provenance and rollback

| Item | Value |
| --- | --- |
| Cloudflare account | 1ec42bd681d6a1e935f8ac18b03de264 |
| UAT Worker | hhc-production-line |
| New UAT version, 100% traffic | e843ea16-238b-4688-bf22-06d3b61d6503 |
| Previous UAT / rollback version | 53b0425a-2a8a-4820-869b-cd42e8c05e3f |
| Unchanged Prod Worker/version | hhc-production-line-prod / 526af32b-2b7b-426f-9c3d-415793438192 |
| UAT Supabase | xxsxfeiifpmcecaibhhz |
| Unchanged Prod Supabase | uvsdnfwceggaoutelsuf |
| Applied additive migration | 20261124150425_uat_project_approval_workflow.sql |
| Migration SHA-256 | d25253e675eca77f3f2c0fec1d865f47b38f5a0765dfdc8a01c708cd12fa507d |
| Deployed bundled worker.mjs SHA-256 | f0cc1b6a58320e3bb216ca34a0572a1bad41800fb28969af9b7232cc392efa68 |
| Deployed workflow-api.mjs SHA-256 | 736fad6383033afb6caf7694e88119300ce77798c54f65384a208700cc09b2c3 |

The CLI generated the SQL file with timestamp 20261124140655. The hosted migration tool recorded the application as 20261124150425; the committed filename was aligned to that actual version without changing SQL bytes or rewriting hosted history. Only this reviewed additive migration was applied. Legacy Cash migrations were not replayed.

The original UAT Worker core matches the already deployed a921bb0 baseline after normalization; all 25 old embedded asset bytes match that baseline. The candidate adds four assets and one API module, preserving the other four modules, fetch/scheduled handlers, PlannerSyncHub and its migration tag. All 29 served candidate assets match exact expected bytes after deployment. Source stays on feat/approval-workflow-uat; main remains ca89b0820f71c19be21a99484327073e295b97fc and uat remains 903e8dfa.

If rollback is needed, route **UAT only** back to version 53b0425a-2a8a-4820-869b-cd42e8c05e3f. Keep the additive private schema, evidence and history; the old UI ignores them. Do not restore legacy Planner state or drop tables as part of Worker rollback. Rollback was documented, not executed.

### Changed source areas

- New workflow-api.mjs and narrow Worker routing; existing bundle builder and deployment test updated.
- New workflows.html/js/css and workflow-inbox.js; narrow integration in api.js, home.js, index.html and planner.html.
- One new additive SQL migration; no existing migration or legacy Planner data rewrite.
- Database/API/UI regression tests, SQL fixture helper, local and guarded hosted check scripts.
- Brief, design, shared contract, implementation plan and this release record. No new runtime dependency.
