import assert from 'node:assert/strict';
import { before, after, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { createWorkflowFixture, configuration, users, videoTemplateConfiguration } from './helpers/project-workflow-fixture.mjs';

let f;
before(async () => { f = await createWorkflowFixture(); });
after(() => f?.db.close());
const binding = role => ({ role });
const person = id => ({ person_id: id });
const template = () => ({ name: 'Hero edit', job_type: 'Hero', stages: [
  { title: 'Plot', brief: 'Plot draft', deliverable: 'Approved plot', submission_kind: 'text',
    work_weight: 2, review_weight: 1, min_work_days: 1, min_review_days: 1,
    assignee: binding('Author'), reviewers: [{ reviewer: binding('Lead'), backup: person(users.backup) }] },
  { title: 'Edit', brief: 'Edit using the plot', deliverable: 'Draft cut', submission_kind: 'file',
    work_weight: 2, review_weight: 1, min_work_days: 1, min_review_days: 1,
    assignee: person(users.successor), reviewers: [{ reviewer: binding('Lead'), backup: null }] }
] });
const write = (id, version, action, payload = {}, actor = users.admin, request = randomUUID()) =>
  f.rpc(actor, 'template_write', [id, version, action, payload, request]);
const read = async (actor = users.planner) => (await f.rpc(actor, 'templates')).templates;
const instantiate = (id, rev, bindings = { Author: users.author, Lead: users.reviewA }, actor = users.planner) =>
  f.rpc(actor, 'template_apply', [id, rev, bindings]);

test('admin saves/publishes immutably; planners see only published snapshot and old revisions are not rewritten', async () => {
  const id = randomUUID(), config = template();
  const v1 = await write(id, 0, 'save', config);
  assert.equal(v1.version, 1);
  assert.deepEqual(await read(), []);
  const key = randomUUID();
  const v2 = await write(id, 1, 'publish', {}, users.admin, key);
  assert.deepEqual(await write(id, 1, 'publish', {}, users.admin, key), v2);
  await assert.rejects(write(id, 2, 'archive', {}, users.admin, key), { code: 'PT409' });
  assert.equal((await read())[0].release, 1);
  const changed = { ...config, name: 'Hero edit v2' };
  const v3 = await write(id, 2, 'save', changed);
  assert.equal((await read())[0].config.name, 'Hero edit');
  assert.equal(v3.config.name, changed.name);
  await assert.rejects(write(id, 2, 'publish'), { code: 'PT409' });
  await write(id, 3, 'publish');
  assert.equal((await read())[0].release, 2);
  assert.equal((await instantiate(id, 1)).template.name, 'Hero edit');
  assert.equal((await instantiate(id, 2)).template.name, 'Hero edit v2');
  await write(id, 4, 'archive');
  assert.deepEqual(await read(), []);
  await assert.rejects(instantiate(id, 2), { code: 'PT404' });
  await write(id, 5, 'publish');
  assert.equal((await read())[0].release, 3);
  await write(id, 6, 'archive');
});

test('catalog configuration requires admin; publishing validates shape; apply rechecks present eligibility and prevents review collisions', async () => {
  const id = randomUUID(), config = template();
  await assert.rejects(write(id, 0, 'save', config, users.planner), { code: '42501' });
  await assert.rejects(read(users.author), { code: '42501' });
  await assert.rejects(f.as(users.planner, tx => tx.query('select * from uat_private.workflow_template')), { code: '42501' });
  await assert.rejects(write(id, 0, 'save', { ...config, stages: [{ ...config.stages[0], bypass: true }] }), { code: '22023' });
  await write(id, 0, 'save', config);
  await write(id, 1, 'publish');
  assert.equal((await read())[0].release, 1);
  await assert.rejects(instantiate(id, 1, { Author: users.author }), { code: '22023' });
  await assert.rejects(instantiate(id, 1, { Author: users.author, Lead: users.author }), { code: '22023' });
  await assert.rejects(instantiate(id, 1, { Author: users.author, Lead: users.noWork }), { code: '22023' });
  await assert.rejects(instantiate(id, 1, { Author: users.author, Lead: users.reviewA }, users.author), { code: '42501' });
  const a = await instantiate(id, 1), b = await instantiate(id, 1);
  assert.notEqual(a.stages[0].id, b.stages[0].id);
  assert.notEqual(a.stages[0].reviewers[0].id, b.stages[0].reviewers[0].id);
  assert.equal(a.stages[0].assignee_id, users.author);
  assert.equal(a.stages[1].reviewers[0].reviewer_id, users.reviewA);
  assert.equal(a.stages[0].reviewers[0].backup_id, users.backup);
  await write(id, 2, 'archive');
});

test('two materialized stages run through existing approval and preserve baseline and legacy Planner', async () => {
  const id = randomUUID();
  const legacy = (await f.db.query('select version,state from public.uat_planner')).rows;
  await write(id, 0, 'save', template());
  await write(id, 1, 'publish');
  const applied = await instantiate(id, 1);
  const c = { ...configuration(), stages: applied.stages, template_source: applied.template };
  const p = await f.command(users.planner, randomUUID(), 0, 'create', {config:c});
  const active = await f.command(users.planner, p.id,p.version,'start');
  assert.equal(active.baseline.template_source.release, 1);
  const stage = active.runtime.stages[0];
  const submitted = await f.command(users.author,p.id,active.version,'submit',{stage_id:stage.id,body:'Exact synthetic Plot',artifact_ids:[]});
  const round = submitted.runtime.stages[0].rounds[0];
  const approved = await f.command(users.reviewA,p.id,submitted.version,'decide',{stage_id:stage.id,round_id:round.id,slot_id:round.slots[0].id,decision:'approve'});
  assert.equal(approved.runtime.current_index,1);
  const handoff = (await f.rpc(users.successor,'list')).tasks.filter(t => t.project_id === p.id);
  assert.equal(handoff.length,1);
  await write(id, 2, 'save', {...template(),name:'Changed'});
  await write(id, 3, 'publish');
  const detail = await f.rpc(users.planner,'detail',[p.id]);
  assert.deepEqual(detail.baseline, active.baseline);
  assert.deepEqual((await f.db.query('select version,state from public.uat_planner')).rows,legacy);
});

test('published video pattern materializes stable source keys while every project receives fresh stage identities', async () => {
  const id = randomUUID();
  await write(id, 0, 'save', videoTemplateConfiguration());
  await write(id, 1, 'publish');
  const bindings = { Pod: users.author, Editor: users.successor, Lead: users.reviewA };
  const a = await instantiate(id, 1, bindings);
  const b = await instantiate(id, 1, bindings);
  assert.equal(a.template.workflow_kind, 'video_phase1');
  assert.equal(a.template.required_window_days, 7);
  assert.deepEqual(a.stages.map(stage => stage.pattern_stage_key), ['video-pod', 'footage-ready', 'editor-final']);
  assert.deepEqual(a.stages.map(stage => stage.stage_type), ['video_pod', 'footage', 'editor']);
  assert.deepEqual(a.stages.map(stage => stage.completion_mode), ['review', 'submit', 'review']);
  assert.deepEqual(a.stages[1].reviewers, []);
  assert.deepEqual(b.stages.map(stage => stage.template_stage_key), a.stages.map(stage => stage.template_stage_key));
  assert.deepEqual(b.stages.map(stage => stage.pattern_stage_key), a.stages.map(stage => stage.pattern_stage_key));
  assert.notDeepEqual(b.stages.map(stage => stage.id), a.stages.map(stage => stage.id));
  const legacyPrivilege = await f.db.query(`select has_function_privilege(
    'authenticated','public.uat_workflow_template_apply_pre_video_phase1(uuid,integer,jsonb)','EXECUTE') as allowed`);
  assert.equal(legacyPrivilege.rows[0].allowed, false);
});
