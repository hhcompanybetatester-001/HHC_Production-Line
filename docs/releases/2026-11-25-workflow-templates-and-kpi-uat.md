# Production Line UAT: no-code templates and KPI exports

Released to team-accessible UAT at 06:17:35 Asia/Bangkok on November 25, 2026 (23:17:35 UTC on November 24). No writes to Production, GitHub shared branches, Google Drive, or Google Sheets.

- UAT origin: https://hhc-production-line.hhcompanybetatester.workers.dev
- Integrated source commit: 38c523e (contains KPI commit 088893a).
- UAT Worker deployment a911d2df-88d6-4d6e-b945-54427c17d49c serves 100% version c072b265-7fab-46e6-916d-aa48e770ad54. Previous rollback version: e843ea16-238b-4688-bf22-06d3b61d6503. All 13 inherited binding names and types, handlers, compatibility date and Durable Object migration tag matched before switch. Production was not changed.
- Additive Supabase UAT migration receipts: 20261124231711 uat_workflow_kpi (source 20261125010100), 20261124231716 uat_workflow_templates (source 20261125010200). Do not reapply under the source file timestamps. No existing migration was replayed.
- Combined Node/PGlite suite 276/276 passed. Local Chromium with Worker and PGlite 10/10 workflow scenarios passed. Local Chromium KPI smoke passed from Workflows through filtered CSV/XLSX using synthetic transport; the separate PGlite tests verify the SQL data and authorization. No actual hosted team-account sign-in or physical mobile test was performed.
- Hosted health is UAT, configured. All 9 changed/new static URLs returned HTTP 200 and exact expected SHA-256. Anonymous templates and KPI APIs returned 401. Metadata in UAT DB confirms no anon EXECUTE to the four new public RPCs; authenticated calls remain role-scoped in the functions. Unrelated embedded assets were preserved from the existing Worker, not rebuilt.
- Existing Planner/Work links to template UI; Admin publishes shared versions, scoped Co-Admin copies a published version into an editable draft and binds eligible named people. No conversion of legacy work; no active structure changes, automatic runtime branch evaluation, skip-review, or sequential reviewer pipeline introduced. KPI report covers logged actions from the new Workflow, not historical legacy tasks or official HR positions. No new policy or score weights are implied.
- Rollback if needed: restore traffic **on UAT only** to the previous Worker version; keep the additive UAT tables and history. Rollback not executed.
