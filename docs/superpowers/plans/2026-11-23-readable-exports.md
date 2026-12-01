# Readable planner exports implementation plan

> Execute inline using superpowers:executing-plans, with one final fresh-context review. User authorized both UAT and Prod deployment.

**Spec:** docs/superpowers/specs/2026-11-23-readable-exports-design.md

**Files:** public/planner-export.js (report mappings, CSV, XLSX, preview/actions), public/planner-export.css (scoped preview styles), public/planner.html (export label/style link), public/vendor/exceljs-4.4.0.min.js and license, package.json/lock and vendor tool, worker.mjs (bounded mapping context), tools/bundle-planner-deployment.mjs, focused export/worker tests and deployment patch/verification tools.

- [x] Add failing tests for name resolution, dates/schedules/zero values, daily overrides, formula safety, workbook formatting and scoped response context.
- [x] Implement report data and lazy local XLSX dependency; keep the original permission boundary and download CSV option.
- [x] Run unit and browser download tests, inspect actual workbook output and preview; run full suite and final review, fixing important findings once with regression tests.
- [x] Download current UAT/Prod artifacts, patch only export response and allowed export assets, verify unrelated code/assets unchanged, publish feature source and deploy UAT then Prod.
- [x] Validate live CSV/XLSX downloads and role boundaries on both; record release and results.

Review focus: sparse/legacy data, explicit editor clears and inheritance, formula-like text, non-admin export scope, Excel date/time and frozen/filtered range, XLSX loader failures and stale modal reads.

Progress: completed and deployed to both environments as explicitly authorized by the user. See docs/releases/2026-11-23-readable-exports.md for versions and live results.

Implementation complete: report tables, context and workbook tests RED→GREEN; first full suite 163/163. Candidate browser downloads against captured UAT/Prod data passed (10/16 clip types, 13 columns, zero missing references), UTF-8 CSV, XLSX parsing/styles/freeze/filter, no page errors, mobile layout and failed-loader retry. No pre-existing package versions changed; ExcelJS pinned at 4.4.0.

Final review: fix monthly mode with retained hidden weekly selections, and vm=p rows with no vp falling back to v. Both have failing regression tests. Visual QA also replaces empty XLSX shared strings with true blank cells and widens the preview sequence header; full file contents remain unchanged by preview truncation. No rulings, deferred minors or declined review areas.

Final: fixed monthly recurrence — `monthly mode does not revive hidden weekly selections when monthly days are empty` RED→GREEN.
Final: fixed legacy view fallback — `legacy per-channel mode without a breakdown preserves the recorded total and zero` RED→GREEN.
Final: true blank XLSX cells — `empty Excel values are true blank cells rather than empty shared strings` RED→GREEN. Imported output workbooks rendered for visual QA; empty fields independently confirmed with openpyxl. Preview heading width and compact display corrected without changing downloaded content.

Final suite 166/166; candidate browser downloads/retry/mobile checks pass for both environments after fixes. No unrelated package versions changed. Deployed UAT then Prod from their individual captured modules. Live downloads pass for both, with no missing reference names or browser errors; anonymous access returns 401 and out-of-tab exports return 403. Home/admin HTML and all unrelated static assets match pre-release snapshots. Binding names/types and compatibility settings remain unchanged.
