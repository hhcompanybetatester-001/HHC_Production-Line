# Readable planner exports implementation plan

> Execute inline using superpowers:executing-plans, with one final fresh-context review. User authorized both UAT and Prod deployment.

**Spec:** docs/superpowers/specs/2026-11-23-readable-exports-design.md

**Files:** public/planner-export.js (report mappings, CSV, XLSX, preview/actions), public/planner-export.css (scoped preview styles), public/planner.html (export label/style link), public/vendor/exceljs-4.4.0.min.js and license, package.json/lock and vendor tool, worker.mjs (bounded mapping context), tools/bundle-planner-deployment.mjs, focused export/worker tests and deployment patch/verification tools.

- [ ] Add failing tests for name resolution, dates/schedules/zero values, daily overrides, formula safety, workbook formatting and scoped response context.
- [ ] Implement report data and lazy local XLSX dependency; keep the original permission boundary and download CSV option.
- [ ] Run unit and browser download tests, inspect actual workbook output and preview; run full suite and final review, fixing important findings once with regression tests.
- [ ] Download current UAT/Prod artifacts, patch only export response and allowed export assets, verify unrelated code/assets unchanged, publish feature source and deploy UAT then Prod.
- [ ] Validate live CSV/XLSX downloads and role boundaries on both; record release and results.

Review focus: sparse/legacy data, explicit editor clears and inheritance, formula-like text, non-admin export scope, Excel date/time and frozen/filtered range, XLSX loader failures and stale modal reads.

Progress: user approved both environments; existing export and scoped API inspected. Dependencies being prepared; no product implementation changed yet.
