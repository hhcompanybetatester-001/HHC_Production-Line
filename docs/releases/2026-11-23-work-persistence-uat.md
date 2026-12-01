# Planner Work persistence UAT release

This records the initial UAT-only rollout. Production remained untouched at that stage. The user subsequently approved the Production deployment and PR #1 merge into main; see docs/releases/2026-11-23-work-persistence-prod.md for the completed Production rollout and read-only verification.

| Environment | Before | After |
| --- | --- | --- |
| UAT Worker | 544ff9c0-d9c0-4bd1-b520-a9b4341d4dbc | 53b0425a-2a8a-4820-869b-cd42e8c05e3f |
| Production Worker | 2f96d5d5-4a06-4626-a5bd-d98cde9000cf | unchanged |

Source application commit: 8c5e167fcdde7e5dc6f8bb63dd821686b2948574 on fix/planner-work-persistence. Baseline latest main/export source: eb5e7743559586cb3cd63d0f09b778286521fdc6. UAT release time: 2026-11-23 12:33:43 Asia/Bangkok.

Only embedded planner.html sections and planner-connection.js changed. Worker handlers, all other modules/assets, bindings, compatibility settings, Cash, icons, readable exports, UAT homepage and external calendar integrations are preserved. No database/schema migration or new dependency.

Verified:214 automated tests,24 local exact-candidate browser checks,7 live UAT checks,4 cleanup checks. Real UAT admin/team users cover persistence, delayed ACK, reload, simulated two-hour inactivity/focus, stale-version conflict, explicit reload/reapply, lost committed response and same-ID retry, and visibility filtering. Final UAT full Work MD5 equals its original14-record collection; only normal version history advanced61→69. QA Work/person removed; created QA identity soft-deleted/inactive for audit history. Production remains version319/27 Work with identical full Work and migration fingerprints.

Rollback: create a UAT-only Worker deployment routing100% to previous version544ff9c0-d9c0-4bd1-b520-a9b4341d4dbc. Do not restore or overwrite database state. The schema is unchanged and old code remains compatible. No rollback action was needed.

The exact original unnamed yai Work cannot be reconstructed from retained version/actor/time-only history. Verified client defects were corrected; historical attribution is not claimed. See docs/incidents/2026-11-23-work-persistence.md for source/database evidence, test matrix, rulings and the future private Work-audit proposal. The later Production approval and rollout are recorded in the separate Production release report.
