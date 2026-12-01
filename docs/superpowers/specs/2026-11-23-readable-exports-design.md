# Readable planner exports

User requests readable, orderly downloads and explicitly authorized both UAT and Prod. Screenshot shows opaque IDs, hex colors, numeric weekdays/flags, w/m recurrence codes, overflowing cells and Excel date hashes.

Keep CSV available with Thai business headings, resolved channel/person/type names, explicit schedules/flags, readable dates, escaped multiline content and CSV formula protection. Add a primary Excel (.xlsx) download because CSV cannot retain widths/styles. XLSX uses the same report data, typed dates and numbers, a title and selected period, wrapped text, readable widths, frozen header/identifier columns, auto filters and restrained header/alternate row styling. No hidden technical IDs or raw JSON in ordinary report columns. Do not invent missing names or measurements; label missing references clearly and preserve zero values.

Keep selected-tab/table permissions and selected date range. Add only name-resolution context from the same already-authorized planner slice to the export response; do not change source records, roles or database schemas. Date-specific clip overrides must reflect inherited defaults, explicit empty editor assignments and per-channel views correctly.

Use pinned ExcelJS 4.4.0 browser bundle, served locally and loaded only when Excel is requested, with its MIT license. Keep existing UTF-8 BOM CSV download. Preview a readable table rather than raw CSV, retaining optional CSV text selection.

Deploy each environment as a surgical patch of its current downloaded Worker/assets, retaining its own UI version, icon assets, bindings and existing handlers. Do not promote the UAT homepage redesign into Prod. Verify real downloads on both systems, inspect workbook contents/styles and capture a visual preview.
