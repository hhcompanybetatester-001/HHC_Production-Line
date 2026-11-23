# Planner Work persistence incident — investigation in progress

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
- Work calendar rWork previously used the weekday of the cursor date rather than the first day of its month. With cursor 18 November, its 42 cells covered 29 October–9 December, while SQL/API covered 1 November–12 December. A saved record in the extra early UI days can be omitted from the next server window; a valid 12 December record could be loaded but not rendered. This is visibility, not database deletion. The fix uses the same monthPlannerRange helper as reads. RED 10/13 failed; GREEN 13/13.
- Save acknowledgement validation previously accepted missing/noninteger/nonincrementing versions and could show success. Now only the exact next integer version advances baseline and displays saved. Failed/pending/conflict states retain data. Work and team Work forms wait for acknowledgement, retain failed inputs and reuse their ID on retry.
- Browser-cache restoration previously forced reload even with pending failed changes. A separate regression observed this reload; pending states now remain in memory and restart guarded auto refresh. Old save/session errors are not allowed to redirect away pending work.
- Do not equate either source defect with the user's original incident without its missing record identity/history. No evidence for a two-hour deletion timer.

Ignored evidence: `.wrangler/work-persistence/` contains deployed modules/assets and actual database function definitions. No real Production Work contents are committed here.

## Additional evidence and scope limits

- The yai-specific 18 November log aggregation contains 26 successful planner_patch calls and 175 successful planner_slice calls. Every observed token lifetime is 3,600 seconds; the Worker stores the access token for the upstream expiry and has no refresh-token renewal flow. This does not establish the user's reported approximately two-hour delay or prove that a particular save failed. No two-hour deletion mechanism was found.
- Catalog inspection finds one direct SQL writer of public.uat_planner: uat_private.uat_planner_save. Patch and restore routes delegate to its lock/version checks. The validation trigger checks fields and returns NEW; deleted-clip recovery stores clips/daily data only; the assignment trigger maintains assignments and returns NEW. None deletes Work on elapsed time. pg_cron is not installed in Production; its Worker has no cron schedule. Unknown external administrative activity cannot be excluded by this limited history.
- Current assignment metadata is not an insert/update/delete audit: it loses rows when assignments/Work are removed and tracks assignment time rather than Work creation. It can corroborate only currently retained assignments, not reconstruct missing Work.
- All 13 inspected database definitions match checked-in migration output in both projects (26/26 canonical parity checks). No database/schema fix is needed for the verified client race. Six new PGlite characterization tests pass, including a controlled SQL-clock +2 hours. Mutation probes show tests reject lost writes, disabled version checks and overbroad deletion. PGlite serializes transactions; live independent-backend lock contention is not represented by this fixture.
- Integrated automated suite after the current fixes: 204/204 passed, zero failed (`full-test.log`). Candidate patch manifests confirm only planner.html and planner-connection.js change, with all Worker logic, other modules and unrelated assets unchanged. Browser integration, final review and UAT rollout remain in progress.

## Proposed future Work audit (not applied)

Use a private, append-only Work audit table populated by a reviewed AFTER UPDATE trigger comparing OLD.state.w and NEW.state.w by ID. Store Work ID, insert/update/delete operation, authorized actor ID, server timestamp, before/after planner versions, changed field names (not values), and an opaque server-generated request correlation UUID. Never store JWTs, cookies, credentials, full Work notes or unnecessary personal content. Deny direct anon/authenticated access; expose a narrowly authorized admin investigation read if needed. Define retention and test every writer/restore path in UAT before considering Production. Production schema changes require separate explicit authorization. This incident makes no schema change.
