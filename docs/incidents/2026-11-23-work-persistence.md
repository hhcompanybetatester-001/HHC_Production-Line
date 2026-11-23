# Planner Work persistence incident — verified fixes deployed to UAT

Status: verified client persistence defects corrected and UAT validation passed. Production was investigated read-only and remains on its original Worker/database versions. The exact fate of the unnamed historical Work is still unconfirmed; this report does not claim that incident has been conclusively reconstructed or resolved.

Scope: production username `yai`; also UAT `yai-uat`. User recalls approximately 18 November 2026, cannot remember the Work name. No Work ID supplied. Work means `public.uat_planner.state.w`, not personal tasks or clip templates.

Constraints: Production reads only; no Production deployment, schema changes or test records. No Cash changes. Implement isolated regression tests and verified fixes, review, then UAT validation. No automatic merge into shared `uat`. Preserve deployed feature differences.

## Baselines

- Main and readable export branch: `eb5e7743559586cb3cd63d0f09b778286521fdc6`; local mirror baseline `57dec82`. Source comparison found only an additional trailing newline in 79 inherited files; 40 files match exactly. No functional source differences.
- Inspected all seven remote branches: main/readable-export trees match. Earlier homepage, three-column, icon and `uat` branches lack later export changes. The Cash branch is excluded.
- Production Worker: `2f96d5d5-4a06-4626-a5bd-d98cde9000cf`, four modules, Supabase `uvsdnfwceggaoutelsuf`; UAT Worker: `544ff9c0-d9c0-4bd1-b520-a9b4341d4dbc`, five modules, Supabase `xxsxfeiifpmcecaibhhz`. Both compatibility date 2026-11-15. Downloaded exact deployed modules as ignored evidence.
- Both deployed planner-connection and auto-refresh assets match latest repository source after line-ending normalization. UAT planner HTML matches; Production planner HTML and api.js retain older environment-specific features. These must not be replaced wholesale.
- Isolated worktree: `C:/Users/natta/.codex/worktrees/planner-work-persistence`; branch `fix/planner-work-persistence`. Native create_worktree did not respond; cancelled its call and used Git fallback. Original checkout left clean.
- Baseline suite: 166 passed, zero failed (`.wrangler/work-persistence/baseline-test.log`).

## Read-only database evidence

- Production initial version 319, 27 Work records, updated 2026-11-23 09:09:23 Asia/Bangkok. `state.w` MD5 `8f86a567f56b002da9109b9363e9794c`. UAT initial version 61, 14 Work records, MD5 `75ef81a502a3feb6a3527145bde25860`.
- Production `yai`: active planner admin/system user, person `6xpssj7`. UAT `yai-uat`: active planner team/system user, same person key in its separate database. Different permitted tabs. No credentials changed.
- Successful yai writes exist on 18 November (versions 118–120, 140–148, 155–168) and 20 November (including 246–248, 302–303). These prove planner writes, not insertion/deletion of a specific Work.
- The 18 November Asia/Bangkok log window contains 60 planner_patch requests, all HTTP 200, and 701 successful planner_slice requests. No planner_patch failure observed in this log window. No request body or Work ID in the retained evidence. Browser requests that never reached Supabase cannot be inferred from this.
- uat_planner_changes has only version, actor_id, created_at. No row IDs, operations, before/after snapshots or changed fields. Therefore the original Work cannot be classified as never committed/deleted/overwritten/filtered from this history alone.
- Actual public/private patch, slice, save, row merge and relevant trigger definitions were read from both databases. Patch acquires a row lock and checks expected_version, constructs incoming from the current full state, applies explicit per-ID deltas, then saves with a second version check. The public wrapper maps serialization conflicts to PT409. No silent conflict resolution in the current client.
- Legacy full-state save remains present and version-protected. No legacy save request observed in the 18 November log path aggregation. Trigger/scheduled-job analysis continues. Production has no Worker cron; UAT has a once-per-minute calendar synchronization schedule.
- Both project health advisory checks are clean. Existing INFO notices about RLS-without-policies are consistent with denied direct table access and RPC functions; no permission change is proposed.

## Reproduced defects (not attribution of the historical incident)

- saveW/saveTW update in-memory state, call sv without awaiting acknowledgement, close the form and render. A visible Work alone does not prove persistence. savePlanner normally indicates saving/saved/failure and retains pending state on failure.
- Automatic refresh has generation, context, modal/draft and pending-save guards. Manual readPlannerWindow previously incremented the generation but unconditionally applied its eventual response. Reproduction: start a read at version N; add Work X and submit PUT; deliver the old GET before the PUT acknowledgement; GET replaces visible state without X; acknowledgement advances baseline to include X and version N+1. A later unrelated edit computes `remove: [X]` and can explicitly delete X at the now-current version. The regression observed this unintended remove before the fix and no removal after it. No claim that yai performed this particular manual-read sequence.
- Calendar investigation ruled out a misleading synthetic reproduction: directly injecting a midmonth cursor made grid dates differ from the API window, but both deployed pages set mo to day 1 during initialization and every inspected month-navigation path preserves that invariant. No route to the injected state was demonstrated in the deployed UI. The unnecessary calendar code change was removed. Thirteen characterization checks now preserve the real day-1 invariant and confirm matching windows across month/year boundaries. This is not evidence for the user's disappearing Work.
- Save acknowledgement validation previously accepted missing/noninteger/nonincrementing versions and could show success. Now only the exact next integer version advances baseline and displays saved. Failed/pending/conflict states retain data. Work and team Work forms wait for acknowledgement, retain failed inputs and reuse their ID on retry.
- Browser-cache restoration previously forced reload even with pending failed changes. A separate regression observed this reload; pending states now remain in memory and restart guarded auto refresh. Old save/session errors are not allowed to redirect away pending work.
- Final review additionally reproduced loss of a typed but unsubmitted form on browser-cache restoration, and pending-state replacement when a discard reload received malformed metadata. Draft-aware cache restoration and complete response validation/normalization before replacement correct these cases.
- Transport failures and timeouts cannot prove a write failed: the server can commit before its acknowledgement is lost. The UI now distinguishes unconfirmed from rejected saves, preserves uncertainty through a subsequent version conflict, retains the same Work ID, and advises checking the existing Work by title/date before recreating it. PUT has a 20-second abort bound. A failed form's close action explicitly retains pending changes; retrying all retained changes is a separately labelled action, not an implicit side effect of saving a different Work.
- Do not equate either source defect with the user's original incident without its missing record identity/history. No evidence for a two-hour deletion timer.

Ignored evidence: `.wrangler/work-persistence/` contains deployed modules/assets and actual database function definitions. No real Production Work contents are committed here.

## Additional evidence and scope limits

- The yai-specific 18 November log aggregation contains 26 successful planner_patch calls and 175 successful planner_slice calls. Every observed token lifetime is 3,600 seconds; the Worker stores the access token for the upstream expiry and has no refresh-token renewal flow. This does not establish the user's reported approximately two-hour delay or prove that a particular save failed. No two-hour deletion mechanism was found.
- The separate 20 November Asia/Bangkok log window contains 17 yai planner_patch calls and 154 planner_slice calls, all HTTP 200. These likewise do not identify a specific Work. Expired-cookie failures that stop at the Worker would not appear in these Supabase RPC logs.
- Catalog inspection finds one direct SQL writer of public.uat_planner: uat_private.uat_planner_save. Patch and restore routes delegate to its lock/version checks. The validation trigger checks fields and returns NEW; deleted-clip recovery stores clips/daily data only; the assignment trigger maintains assignments and returns NEW. None deletes Work on elapsed time. pg_cron is not installed in Production; its Worker has no cron schedule. Unknown external administrative activity cannot be excluded by this limited history.
- Current assignment metadata is not an insert/update/delete audit: it loses rows when assignments/Work are removed and tracks assignment time rather than Work creation. It can corroborate only currently retained assignments, not reconstruct missing Work.
- All 13 inspected database definitions match checked-in migration output in both projects (26/26 canonical parity checks). No database/schema fix is needed for the verified client race. Six new PGlite characterization tests pass, including a controlled SQL-clock +2 hours. Mutation probes show tests reject lost writes, disabled version checks and overbroad deletion. PGlite serializes transactions; live independent-backend lock contention is not represented by this fixture.
- First integrated suite: 204/204 passed (`full-test.log`). Final review then added coverage and corrections; final results below supersede this intermediate run.

## Final local verification

- Final independent review identified four functional Important issues and an Important forensic wording issue. All were addressed with controlled regressions/document correction. Its recovery-coverage suggestion was promoted and covered with successful/failed read characterizations. No deferred minor remains.
- Final full suite on the final source: **214/214 passed**, zero failed (`verified-full-test.log`). New tests cover the real production mutation/delta behavior, read generations, atomic malformed discard, acknowledged/unconfirmed/rejected/conflict states, a 20-second save bound, cache-restored drafts, explicit pending retry and normalized calendar visibility. DB tests are characterization of correct existing protections, not evidence of a former database bug.
- Final browser integration: **24/24 passed** (12 UAT-compatible and 12 Production-compatible candidates), no JavaScript page errors. Local HTTP bridge executes actual public RPCs in synthetic PGlite. Tests cover immediate/+2h reload, inactivity/focus, stale read ordering, network/auth failure, explicit retry, conflict/reload/reapply, typed cache-restored forms, malformed discard and date/filter visibility. Actual Chromium PUT replay after a committed dropped response was observed; its resulting 409 now remains unconfirmed and preserves one stable Work ID.
- Tested candidate Worker SHA-256: UAT `ea6272a534af1b26637ef28a63cc8e28bfe54b9eab4f8d681d1386f8ccea316f`; Production-compatible `95b2ab4715b4c5d4c4a5a742c3783847d8d01103be9e115c76188a0955e9b539`. Only two embedded assets change. The Production-compatible candidate is local verification only, not a Production deployment.
- Limits: PGlite serializes transactions; independent-backend lock contention and external scheduled jobs are not simulated. Browser visibility/pageshow/reauthentication are controlled simulations. Poll/focus fallback is exercised; WebSocket transport is not claimed by the local harness. No browser or database test used real Production data.
- Pre-UAT recheck: Production remains version319 with the initial27 Work/MD5; migrations fingerprint `cb7a3d3fae8826ad6b72bc3bbcee2dfa` (26 migrations). UAT remains version61 with14 Work/MD5; migrations fingerprint `60ac85a663f5db785c23d49a2a3d9f26` (28 migrations). Binding names/types and deployed versions still match the baselines. Rollback target for UAT is Worker `544ff9c0-d9c0-4bd1-b520-a9b4341d4dbc`, 100% traffic; no data/schema rollback is involved.

## Live UAT verification and final delivery

- UAT released 23 November 2026 at 12:33:43 Asia/Bangkok: Worker `53b0425a-2a8a-4820-869b-cd42e8c05e3f`, source commit `8c5e167fcdde7e5dc6f8bb63dd821686b2948574`, branch `fix/planner-work-persistence`. UAT origin: https://hhc-production-line.hhcompanybetatester.workers.dev.
- Seven live checks passed: deployed candidate byte attestation; admin-assigned Work read-only to team; real committed ACK before form closure/immediate reload; server-backed Work after a simulated 7,200,000 ms inactive/focus cycle; two distinct real accounts receiving safe stale-version conflict then explicit reload/reapply preserving both Work edits; real Supabase commit followed by lost browser response and same-ID conflict retry with no duplicate; filters/another month hiding records while stored data stays unchanged. No browser JavaScript or routing errors.
- All 25 asset responses match the exact expected UAT candidate. Only planner.html and planner-connection.js changed; the other23 assets, including homepage/admin/icons/export assets, remain unchanged. All five UAT modules preserve their original handler logic. All13 UAT and9 Production binding names/types and compatibility settings are preserved.
- The live helper created one uniquely named QA person/account and three QA Work records. Its four cleanup checks passed: exact owned Work removal; QA account soft-deleted/inactive; exact QA person removed; pre-existing bounded Work hashes unchanged. Final database verification covers the entire Work collection: UAT version69,14 Work, MD5 `75ef81a502a3feb6a3527145bde25860`, equal to the original full collection. Zero QA Work and zero active QA accounts remain. The soft-deleted test identity and normal version/audit history remain intentionally.
- Production final verification: Worker still `2f96d5d5-4a06-4626-a5bd-d98cde9000cf`; planner still version319,27 Work, MD5 `8f86a567f56b002da9109b9363e9794c`; migration fingerprint unchanged. No Production test records, record/schema changes, restore, credentials reset or deployment occurred.
- Worktree: `C:/Users/natta/.codex/worktrees/planner-work-persistence`. Local implementation commits `7f83642`, `f9e01dd`; canonical GitHub application commit above is built against latest main/export source. No shared uat/main merge or history rewrite was performed for this incident.
- Draft Pull Request: https://github.com/hhcompanybetatester-001/HHC_Production-Line/pull/1, head fix/planner-work-persistence, base main. It is intentionally not merged; Production deployment is not authorized.

Changed product files: public/planner-connection.js (read sequencing/atomic validation, draft guards, bounded acknowledged saves and explicit uncertain/conflict recovery); public/planner.html (detached normalization support and acknowledged Work/team Work forms with stable-ID retry). tools/patch-work-persistence.mjs preserves exact environment modules and unrelated assets. Six test files cover the client, dialog, normalized calendar and real SQL boundaries. No product SQL migration, dependency, Cash or external calendar configuration change.

| Requested scenario | Evidence and result |
| --- | --- |
| Create Work / immediate reload | Real PostgreSQL-compatible SQL and live UAT RPC/UI passed |
| Reload after simulated two hours | Controlled SQL clock, browser clock and server-backed UAT Work passed; no wall-clock wait |
| Inactive / focus / Auto Refresh | Guarded browser checks and live UAT inactive/focus cycle passed |
| Different users edit different Work | SQL stale-version conflict/retry and live admin/team reload/reapply preserve both |
| Same Work concurrency | Real SQL RPC rejects stale version; no silent overwrite |
| Stale API responses | RED→GREEN generation/order/deletion regression; actual SQL browser bridge passed |
| Network failure / uncertain commit | Local aborted/partial/replayed/hung response checks and live committed-lost-response passed |
| Session changes | Controlled401 retains data and permits same-ID retry after simulated reauthentication; no actual one-hour expiry wait |
| Save retry | Stable ID and no duplicates in local and live UAT checks |
| Outside range / filters | SQL retains hidden Work; browser and live UAT filters/month changes do not delete |
| Another user changes Work | Current-version guards and explicit reload/reapply passed |
| Explicit deletion | SQL removes only intended ID; live cleanup removes only owned QA IDs |
| Existing features / environment split | Complete214-test suite, unchanged modules/assets and exact deployed environment patches passed |

## Readiness, limitations and rulings

Local verification and UAT verification pass. The compatible Production artifact is prepared/tested locally, but Production deployment requires new explicit user authorization. No schema migration is required by these fixes. The missing historical Work identity and lack of per-row audit remain a blocker to conclusively classifying the original event as never saved, deleted, overwritten or filtered. A future audit schema is only proposed below and needs its own review/UAT testing and explicit Production authorization.

Rulings made: (1) fix only evidenced defects and keep the historical conclusion open; cost is a possible additional unknown mechanism. (2) use an isolated Git worktree after the native creator stalled; original checkout is preserved. (3) remove the unsupported synthetic-calendar runtime change and test the real day-1 invariant; an unknown external midmonth-cursor caller is not hardened, but none was found. (4) treat changed recovery-flow coverage as important and add passing success/failure characterizations. The final review set aside historical attribution (still limited) and live UAT behavior (subsequently verified as above). No deferred minor findings remain.

Final evidence: `.wrangler/work-persistence/verified-full-test.log`, `browser-final-candidates-results.json`, `browser-final-candidates.log`, `uat-live-before.json`, `uat-live-run.json`, cleanup journal and screenshots. Ignored live evidence contains private UAT records and is not committed. Reproduction/final fix evidence includes read-race-red.log, final-review-red.log, replayed-put-red.log and corresponding GREEN logs.

## Proposed future Work audit (not applied)

Use a private, append-only Work audit table populated by a reviewed AFTER UPDATE trigger comparing OLD.state.w and NEW.state.w by ID. Store Work ID, insert/update/delete operation, authorized actor ID, server timestamp, before/after planner versions, changed field names (not values), and an opaque server-generated request correlation UUID. Never store JWTs, cookies, credentials, full Work notes or unnecessary personal content. Deny direct anon/authenticated access; expose a narrowly authorized admin investigation read if needed. Define retention and test every writer/restore path in UAT before considering Production. Production schema changes require separate explicit authorization. This incident makes no schema change.
