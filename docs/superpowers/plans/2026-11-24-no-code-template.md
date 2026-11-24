# No-code Workflow Templates Implementation Plan

> **For agentic workers:** Use TDD and execute task-by-task.

**Goal:** Create, revise, publish, retire and apply reusable workflow templates to a new draft, without changing V1 project state transitions.
**Architecture:** Private PostgreSQL catalog plus established actor-scoped RPC. Worker routes use the V1 auth/error gate; standalone browser editor applies templates into the normal draft.
**Stack:** JS, Worker, Supabase/PostgreSQL and PGlite.
**Spec:** docs/superpowers/specs/2026-11-24-no-code-template-design.md

- [ ] Add failing DB cases for ACL, stored draft/publishing and immutable versions, assignment mapping, validation and active-project/legacy invariants. Observe RED.
- [ ] Build additive catalog SQL with version locks, idempotency, explicit state, bounded JSON validation and existing planner eligibility. Rerun.
- [ ] Add API and UI acceptance (including invalid responses and a functional draft entry point). Observe RED.
- [ ] Connect minimal Worker dispatch, templates page and draft mapping. Run targeted and full regression; document observed limits.
