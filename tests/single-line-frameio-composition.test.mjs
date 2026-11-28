import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = async path => readFile(new URL('../' + path, import.meta.url), 'utf8').catch(() => '');

test('the integrated build exposes Single Line exact-stage controls beside the canonical Review workbench', async () => {
  const [inline, bundle, dependencySql, reviewSql] = await Promise.all([
    read('public/workflow-task-inline.js'),
    read('tools/bundle-planner-deployment.mjs'),
    read('supabase/migrations/20261125025500_uat_workflow_dependencies.sql'),
    read('supabase/migrations/20261128124500_uat_review_workflow_integration.sql'),
  ]);

  assert.match(inline, /export function taskModel\(/);
  assert.match(bundle, /workflow-task-inline\.js/);
  assert.match(dependencySql, /stage_flow/);
  assert.match(reviewSql, /create or replace function uat_private\.wf_submit/);
});
