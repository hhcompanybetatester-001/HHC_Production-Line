# Planner Work persistence implementation plan

> Execute using superpowers:executing-plans with a final fresh-context review. Independent calendar regression and PostgreSQL characterization tasks use dispatching-parallel-agents; they own separate files. User authorized implementation and UAT validation; Production changes are prohibited.

**Goal:** Correct verified state replacement and visibility defects while preserving expected-version checks and existing environment-specific features.

**Spec:** User's attached incident request; factual investigation and constraints in docs/incidents/2026-11-23-work-persistence.md.

**Architecture:** Keep explicit per-record deltas and existing PostgreSQL row-lock/version protections. Guard every manual read against later reads, later mutations, pending writes and regressive versions. Do not automatically rebase conflicts. A reload that explicitly discards pending changes remains an explicit confirmed action and commits no state until the response is validated/normalized. Work save UI must await a valid acknowledgement, retain failed drafts and stable IDs, and distinguish rejected from unconfirmed saves. Characterize date-window visibility using the real normalized cursor; no calendar runtime change is required.

**Global constraints:** No Production writes/deployment/test records/schema changes. No Cash changes. No shared uat merge, force push, or overwrite of newer deployments. No new runtime dependency. Audit schema proposal only unless a later authorized UAT migration is necessary.

## Review focus

- Delayed read applied between PUT submission and acknowledgement must not make the next delta delete a saved Work.
- Manual discard/recovery flows must still work with the new read guards; failures must retain pending data.
- Save responses must carry an integer next version before any success state or baseline advancement.
- Failed-save retry must reuse the existing Work ID; session reauthentication must preserve pending edits and never silently redirect them away.
- The visible Work calendar range, loaded range and post-refresh range must agree across month boundaries; filtering must not modify stored records.

## Tasks

- [x] Establish read-only deployed/source/database baselines and clean isolated worktree (166 baseline tests).
- [x] Reproduce manual-read overlap leading to unintended removal, out-of-order reads, and stale read errors. RED: 3 failing behavioral tests in tests/planner-work-persistence.test.mjs.
- [x] Guard readPlannerWindow/applyPlannerWindow/load/recovery/discard flows in public/planner-connection.js; make stale reads/errors inert and rerun RED tests plus existing refresh tests.
- [x] Add RED tests for missing/invalid save acknowledgements, pending/conflict/session states and retry. Implement minimal acknowledgement and Work-form confirmation changes. Preserve failed Work IDs and user data; no silent conflict overwrite.
- [x] Calendar characterization: confirm the real day-1 cursor/window invariant. Synthetic midmonth injection is not evidence of a deployed defect; runtime change removed after review.
- [x] Database task: tests/work-persistence-db.test.mjs characterizes synthetic PGlite persistence/reload/+2h, different/same Work conflicts, safe reload retry, date filtering and intended-ID deletion. No SQL product changes.
- [x] Finish forensic log/trigger/mutator/session review and document original-incident limitations plus minimal row audit proposal (ID/op/actor/time/version/field names/request ID, no secrets or unnecessary content).
- [x] Run integrated full suite and browser reproduction/controlled two-hour, inactivity/focus, session/network failure and retry checks. Obtain one final review; fix important issues with regression tests. Final214/214 automated and24/24 browser checks pass.
- [x] Patch only approved persistence assets into exact UAT baseline, preserve every unrelated module/asset/binding; record rollback version. UAT53b0425a released;7 live checks and4 cleanup checks pass.
- [x] Commit/publish fix branch and report verified mechanisms, historical limitations, test evidence, UAT version/readiness and Production authorization blocker. Draft PR#1 targets main; no shared uat/main merge or Production deployment.

Ruling: Historical yai incident cannot currently be reconstructed to a specific Work because neither its name/ID nor per-row audit history is available. Fix and describe only independently reproduced defects; never claim either was conclusively the historical mechanism.

Ruling: Native managed worktree creation stalled and was cancelled. Git fallback created the requested isolated branch at the latest local mirror, preserving the original checkout.

Final: fixed malformed discard replacement — four malformed snapshot regressions RED→GREEN; full metadata/row validation and nonpublishing normalization precede committing S/baseline/version.
Final: fixed typed draft BFCache reload — `returning through the browser cache preserves typed Work fields before their first Save` RED→GREEN; reuse the modal/inline draft guard and restart polling.
Final: fixed ambiguous acknowledgement/timeout — commit-before-lost-response and hanging-save regressions RED→GREEN; bounded abort, persistent unconfirmed state, same-ID retry and explicit conflict guidance.
Final: fixed closed failed Work being implicitly retried — `saving a different Work does not silently retry a previously failed closed Work` RED→GREEN; close retains edits explicitly and all-pending retry requires its labelled action.
Final: Ruling: The synthetic calendar cursor was not reachable through inspected deployed initialization/navigation. Removed its unnecessary runtime change and corrected report/tests to the actual day-1 invariant; cost is that an unknown external caller injecting a midmonth cursor is not hardened, but no such caller was found.
Final: Ruling: Promoted the recovery test gap from Minor to Important because allowWhileSaving is changed control flow that must preserve clip recovery. Added successful and failed confirmation-read characterizations; both pass. No runtime recovery change beyond the reviewed read guard was needed.
Final: Declined-to-judge rulings: the original yai Work's fate remains unproven (missing identity/history); live UAT behavior will be checked only after deployment. Cost if wrong: an additional historical mechanism may remain outside these verified fixes. Do not declare the original incident conclusively resolved.

Final browser finding: Chromium replayed an already committed PUT after a dropped response, surfacing409 without a transport exception. Extended the existing conflict regression RED→GREEN and preserved unconfirmed state for every409. Full suite214/214, final exact-candidate browser24/24. No second reviewer or unverified fix pass.

Final UAT: live Worker53b0425a,7/7 checks,4/4 cleanup checks; original global14 Work MD5 restored by exact QA-only cleanup (no state restore). Production unchanged Worker2f96d5d5, version319/27 Work, identical full Work/schema fingerprints. Full report/release notes committed. Historical original-record attribution and Production authorization remain explicitly unresolved, not implied by passing fixes.

Subsequent approved Production rollout: user explicitly authorized deploying the verified fix and merging PR #1 into main. Fresh 214/214 tests passed. The exact tested four-module Production candidate was deployed as Worker526af32b at 13:10:44 Asia/Bangkok, preserving its existing homepage and other assets. Five live read-only checks passed; zero Planner writes, no page errors, complete planner version319/state MD5 unchanged, 27 Work unchanged and 26 migrations retained. No schema change or Production test record. See docs/releases/2026-11-23-work-persistence-prod.md. PR #1 is the approved main integration path; shared uat remains unchanged. The original historical Work attribution remains unresolved.
