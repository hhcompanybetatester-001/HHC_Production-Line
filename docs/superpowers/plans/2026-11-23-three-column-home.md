# Three-column UAT home implementation plan

> Use superpowers:executing-plans. User authorized implementation and UAT deployment; no further approval gate.

**Goal:** Match the approved three-column screenshot while keeping all live task behavior.

**Architecture:** In-place HTML/CSS/JS changes. Main detail and status sidebar stay inside task-detail, sharing existing guards. No new dependency, database migration or API changes.

**Spec:** docs/superpowers/specs/2026-11-23-three-column-home-design.md

**Files:** public/index.html (single navigation and initial empty layout), public/home.js (hide the relocated navigation before login), public/task-home.js (main/sidebar placement), public/task-home.css and public/tokens.css (compact three-column styling), tools/check-task-home*.mjs (layout and behavior checks). Keep worker.mjs unchanged.

- [x] Add browser assertions for three distinct desktop columns, source status/personal completion in right column, no percentage, single main navigation. Observe failure.
- [x] Move existing controls into the approved layout, preserving ownership and handlers. Check populated, empty and completed tasks and all five viewport widths.
- [x] Run relevant tests and one final whole-change review; fix important findings and verify.
- [x] Capture Production baseline; publish feature branch; bundle and deploy only hhc-production-line, preserving all bindings/secrets. Verify UAT login, exact assets, Drive 303/anonymous 401, and unchanged Production version/homepage.

Review focus: drafts in the moved status panel, empty/non-clip/completed states, mobile back/focus, long status/title content, no source URL disclosure.

Complete: desktop three-column geometry test observed RED on the old layout, then GREEN after the in-place change. Browser forms, paging, source status, draft guards and 320/375/414/768/1440 widths pass. Desktop/mobile screenshots visually inspected. Full suite passes 158/158 after the review fix. Production baseline recorded and confirmed unchanged: version b3815405-2c28-4727-9cd8-93ec54d59c75; homepage SHA-256 FDFF2187FDB147543B70B1C61F8FFA0ED54C0EB1A67FAAA75561C3E2AB9D891B.

Final: fixed one Important review finding, an unintended native completed-task disclosure after removing its summary. Regression `selected completed task stays fully expanded without a native disclosure control` RED→GREEN; unwrapped the existing children to preserve always-visible details, suite 158/158. No other findings or declined review areas; no rulings or deferred minors.

Released 2026-11-23 (Asia/Bangkok): UAT version 6d1ed0b6-b98f-468f-a7fd-ce3a3ed8558e at 100% traffic. Application source c49a4f5fcbdf305a07206188c9eb3cecffc5ada8 on codex/my-task-three-columns-uat. No shared-branch merge.

Live smoke passed: admin login, 6/6 deployed assets match source, three distinct desktop columns, navigation hidden before login, authenticated Drive 303/no-store/no-referrer and anonymous 401, all filters, original forms opened without creating records, no mobile overflow, zero browser page errors. No sample records or new comments/checklists/images were inserted.
