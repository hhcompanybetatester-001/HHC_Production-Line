# Readable planner CSV and formatted Excel exports

User explicitly authorized both UAT and Prod on 2026-11-23 (Asia/Bangkok).

Exports now contain Thai business headings, channel/person/type names, readable dates and recurring schedules, and retain numeric zero values. Technical IDs and color columns are removed from routine reports. CSV keeps UTF-8 BOM, escaping and formula protection. The primary Excel download adds wrapped cells, useful widths, date/number formats, alternating rows, filters, frozen headers and identifier columns. ExcelJS 4.4.0 is pinned, vendored with its MIT license and loaded only when Excel is requested. CSV remains available if the optional library fails to load.

| Environment | Previous version | Readable exports version | Live clip types |
| --- | --- | --- | --- |
| UAT | 16c13d7f-d2dd-454f-81b0-82d83d05aeef | 544ff9c0-d9c0-4bd1-b520-a9b4341d4dbc | 10 |
| Prod | 9ac4665d-0e77-4ff3-996d-3657af119248 | 2f96d5d5-4a06-4626-a5bd-d98cde9000cf | 16 |

Application source: branch codex/readable-planner-exports, commit 81255d7882b38b352554feca27c1bfde4919d1d7. Local implementation commits: 7d11ac8 and e540c58. Uploaded modules were patched from each environment's deployed artifacts using tools/patch-readable-exports.mjs. Only the scoped export response and five export-related assets changed. UAT retains its five-module application and redesigned homepage; Prod retains its four-module application and existing homepage. No schema, data or secret configuration changes were made.

Verification:

- Full suite: 166 tests passed, zero failed. Final review findings on monthly recurrence and legacy view fallback were fixed with regression tests. Blank Excel fields have a separate regression.
- Candidate browser downloads use captured real UAT/Prod data. CSV and XLSX parse correctly; XLSX import/render and independent openpyxl checks verify blank cells, dates, filter range and frozen panes. Optional-library failure/retry and 375 px layout checks pass.
- After deployment, actual browser downloads pass on both origins: 13 business columns, 10 UAT / 16 Prod types, zero unresolved name references, UTF-8 BOM CSV and valid formatted XLSX. Excel library is absent until the Excel action. No browser JavaScript errors or mobile page overflow.
- Anonymous export remains 401; exporting settings outside the clip tab remains 403. The existing role-scoped slice and allowed-table check are unchanged. The test suite covers narrower role data boundaries.
- Live homepage and admin HTML remain byte-identical; planner HTML differs only by its export button label and export stylesheet link. All 18 UAT and 14 Prod unrelated pre-existing non-HTML assets retain their SHA-256 hashes, including the supplied site icons. Health responses, all 13 UAT / 9 Prod binding names/types, compatibility date and flags match pre-release state.

Ignored evidence is stored under .wrangler/export-release: baseline module maps, candidate manifests, full-test.log, live-before.json, live-results-uat.json, live-results-prod.json, browser previews and live CSV/XLSX downloads. These contain real user data and are not committed. Read-only login/export checks did not create or modify planner records.
