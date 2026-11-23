# Planner Work persistence Production release

The user explicitly approved deploying the verified fix to Production and merging PR #1 into main after UAT validation. No application changes were made after that validation. This report records the Production deployment and verification before the authorized merge.

| Item | Value |
| --- | --- |
| Production origin | https://hhc-production-line-prod.hhcompanybetatester.workers.dev |
| Worker | hhc-production-line-prod |
| Previous version / rollback target | 2f96d5d5-4a06-4626-a5bd-d98cde9000cf |
| Deployed version, 100% traffic | 526af32b-2b7b-426f-9c3d-415793438192 |
| Deployment time | 2026-11-23 13:10:44 Asia/Bangkok |
| Application source commit | 8c5e167fcdde7e5dc6f8bb63dd821686b2948574 |
| PR | https://github.com/hhcompanybetatester-001/HHC_Production-Line/pull/1 |
| UAT version, unchanged | 53b0425a-2a8a-4820-869b-cd42e8c05e3f |

The uploaded four-module artifact is the exact Production-compatible candidate previously exercised by browser/SQL integration tests. Its worker.mjs SHA-256 is `95b2ab4715b4c5d4c4a5a742c3783847d8d01103be9e115c76188a0955e9b539`, checked again inside the deployment call before upload. Only approved sections of embedded planner.html and planner-connection.js change. Production retains its previous homepage, modules, bindings, compatibility settings, icons, readable exports and other assets. The UAT homepage was not promoted. No Cash, dependencies, database schema or data migration changes.

Verification:

- Fresh full suite: 214/214 passed, zero failures, before rollout. Prior exact-candidate integration: 24/24 browser checks; live UAT: 7/7 and cleanup: 4/4 passed.
- Five live Production read-only checks passed: exact candidate asset bytes with unchanged homepage/admin/unrelated assets; authenticated scoped Work loaded without JavaScript errors; unsubmitted typed draft survived a simulated browser-cache restore; UTF-8 BOM CSV and formatted Excel downloads worked; anonymous Planner access remained denied.
- The Production smoke test attempted zero Planner/API writes after login, created no test records and produced zero page errors. It did not exercise real Production saves; mutation/ACK/conflict/retry behavior was verified in the synthetic browser/SQL environment and live UAT.
- Full Production planner state remained version319, MD5 `bd74211106900f7cd229f09c3f4d3178`; full Work collection remained 27 records, MD5 `8f86a567f56b002da9109b9363e9794c`. The bounded browser window loaded 26 of those records; database comparison covers all27. Updated_at remained 2026-11-23 09:09:23.439108 Asia/Bangkok. Migration count remained26, and no DDL was executed.
- All9 Production and13 UAT binding definitions and compatibility settings remained identical to preflight. UAT retained its deployment. The PR preflight found no merge conflicts; main integration is explicitly authorized.

Rollback, if required: deploy the previous Production Worker version above to100% traffic. Do not restore or overwrite database data. No rollback was needed.

Ignored private evidence: `.wrangler/work-persistence/prod-release-test.log`, `prod-live-before-results.json`, `prod-live-after-results.json`, and the read-only baseline/assets/downloads. Real Work content and credentials are not committed.

Verified client defects are fixed. The original unnamed historical yai Work still cannot be conclusively reconstructed from the available audit history. See the incident report and earlier UAT release report for mechanisms, limits and the separately proposed future audit.
