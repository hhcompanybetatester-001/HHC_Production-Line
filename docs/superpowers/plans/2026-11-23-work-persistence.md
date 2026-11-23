# Planner Work persistence implementation plan

> Execute using superpowers:executing-plans with a final fresh-context review. Independent calendar regression and PostgreSQL characterization tasks use dispatching-parallel-agents; they own separate files. User authorized implementation and UAT validation; Production changes are prohibited.

**Goal:** Correct verified state replacement and visibility defects while preserving expected-version checks and existing environment-specific features.

**Spec:** User's attached incident request; factual investigation and constraints in docs/incidents/2026-11-23-work-persistence.md.

**Architecture:** Keep explicit per-record deltas and existing PostgreSQL row-lock/version protections. Guard every manual read against later reads, later mutations, pending writes and regressive versions. Do not automatically rebase conflicts. A reload that explicitly discards pending changes remains an explicit confirmed action. Work save UI must await a valid acknowledgement, retain failed drafts and stable IDs, and expose saving/failure/conflict state. Align rWork's 42-day grid with the loaded API date window.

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
- [ ] Guard readPlannerWindow/applyPlannerWindow/load/recovery/discard flows in public/planner-connection.js; make stale reads/errors inert and rerun RED tests plus existing refresh tests.
- [ ] Add RED tests for missing/invalid save acknowledgements, pending/conflict/session states and retry. Implement minimal acknowledgement and Work-form confirmation changes. Preserve failed Work IDs and user data; no silent conflict overwrite.
- [ ] Calendar task: agent owns rWork origin line and tests/work-calendar-window.test.mjs, proving loaded/view bounds independently, RED→GREEN.
- [ ] Database task: agent owns tests/work-persistence-db.test.mjs; synthetic PGlite SQL covers persistence/reload/+2h, different/same Work conflicts, safe reload retry, date filtering and intended-ID deletion. Characterization expected green, no SQL product changes.
- [ ] Finish forensic log/trigger/mutator/session review and document original-incident limitations plus minimal row audit proposal (ID/op/actor/time/version/field names/request ID, no secrets or unnecessary content).
- [ ] Run integrated full suite and browser reproduction/controlled two-hour, inactivity/focus, session/network failure and retry checks. Obtain one final review; fix important issues with regression tests.
- [ ] Patch only approved persistence assets into exact UAT baseline, preserve every unrelated module/asset/binding; record rollback version. Deploy only UAT after passing tests/review. Test synthetic UAT Work records and clean up only those IDs.
- [ ] Commit/publish fix branch and report verified mechanisms, historical limitations, test evidence, UAT version/readiness and Production authorization blocker. Do not merge shared uat or deploy Production.

Ruling: Historical yai incident cannot currently be reconstructed to a specific Work because neither its name/ID nor per-row audit history is available. Fix and describe only independently reproduced defects; never claim either was conclusively the historical mechanism.

Ruling: Native managed worktree creation stalled and was cancelled. Git fallback created the requested isolated branch at the latest local mirror, preserving the original checkout.
