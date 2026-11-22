# UAT three-column My Task

User approved implementation and UAT deployment on 2026-11-23. Match the supplied dark purple reference closely: compact task list left, task detail centre, source clip status and personal completion right. Keep one top navigation; no duplicate sidebar or See All action. Preserve Today/Tomorrow/All/Completed filters, existing task forms, source permissions, history paging, refresh/draft guards and mobile back navigation.

Do not show percentages, fake progress, sample records, fake files, comments or checklists. Without task image data, use type icons rather than invented thumbnails. The shared Drive folder continues through /api/resources/briefs with the existing server secret. No database or Worker API changes. No Production writes.

At desktop widths the centre and right panels share the existing task-detail ownership, so all draft and mutation guards still cover both. At tablet widths stack the status beside/below the selected detail as space allows; at mobile widths keep list → detail → back. Use current named design tokens, Thai fonts and existing vanilla JavaScript.
