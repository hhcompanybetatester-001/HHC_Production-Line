import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { configuration, createWorkflowFixture, users } from './helpers/project-workflow-fixture.mjs';

let f;
before(async () => { f = await createWorkflowFixture(); });
after(() => f?.db.close());

const run = (project, actor, action, payload = {}, requestId = randomUUID()) =>
  f.command(actor, project.id, project.version, action, payload, requestId);
const events = async projectId => (await f.db.query(
  `select * from uat_private.workflow_evidence_event where project_id=$1 order by source_event_seq,source_ordinal`,
  [projectId]
)).rows;
const createStarted = async (config = configuration()) => {
  const draft = await f.command(users.planner, randomUUID(), 0, 'create', { config });
  return run(draft, users.planner, 'start');
};
const submit = (project, key = randomUUID()) => {
  const stage = project.runtime.stages[project.runtime.current_index];
  const payload = { stage_id: stage.id, body: 'Synthetic evidence', artifact_ids: [] };
  return { payload, promise: run(project, users.author, 'submit', payload, key) };
};

test('normal confirmed workflow captures assignment, submission and per-reviewer evidence without a tenant binding', async () => {
  const config = { ...configuration(), template_source: { id: randomUUID(), release: 7, name: 'Synthetic template', job_type: 'Synthetic' } };
  const draft = await f.command(users.planner, randomUUID(), 0, 'create', { config });
  const active = await run(draft, users.planner, 'start');
  const stage = active.runtime.stages[0];
  const submitted = await run(active, users.author, 'submit', {
    stage_id: stage.id,
    body: 'Synthetic evidence',
    artifact_ids: []
  });

  const result = await f.db.query(
    `select event_type, tenant_id, project_id, stage_id, actor_id, recipient_id,
            submission_id, revision, review_round_id, review_slot_id, task_key,
            template_id, template_release, occurred_at
       from uat_private.workflow_evidence_event
      where project_id = $1
      order by source_event_seq, source_ordinal`,
    [draft.id]
  );

  assert.deepEqual(result.rows.map(row => row.event_type), [
    'project_draft_created', 'project_confirmed', 'work_assigned',
    'work_submitted', 'review_assigned', 'review_assigned'
  ]);
  assert.ok(result.rows.every(row => row.tenant_id === null));
  assert.equal(result.rows[0].template_id, config.template_source.id);
  assert.equal(result.rows[0].template_release, 7);
  const submission = result.rows.find(row => row.event_type === 'work_submitted');
  assert.equal(submission.submission_id, submitted.runtime.stages[0].submissions[0].id);
  assert.equal(submission.actor_id, users.author);
  assert.equal(submission.revision, 1);
  const assigned = result.rows.filter(row => row.event_type === 'review_assigned');
  assert.deepEqual(assigned.map(row => row.recipient_id), [users.reviewA, users.reviewB]);
  assert.deepEqual(assigned.map(row => row.review_slot_id), submitted.runtime.stages[0].rounds[0].slots.map(slot => slot.id));
});

test('return cancels pending sibling reviews and a retry-safe resubmission preserves the revision chain', async () => {
  const config = configuration();
  config.stages = config.stages.slice(0, 1);
  let project = await createStarted(config);
  const firstRequest = randomUUID();
  const first = submit(project, firstRequest);
  const submitted = await first.promise;
  const retry = await run(project, users.author, 'submit', first.payload, firstRequest);
  assert.equal(retry.version, submitted.version);
  const round = submitted.runtime.stages[0].rounds[0];
  project = await run(submitted, users.reviewA, 'decide', {
    stage_id: config.stages[0].id, round_id: round.id, slot_id: round.slots[0].id,
    decision: 'return', reason: 'Synthetic correction'
  });
  const second = await submit(project).promise;
  const rows = await events(project.id);
  assert.equal(rows.filter(row => row.event_type === 'work_submitted').length, 2);
  assert.equal(rows.filter(row => row.event_type === 'review_assigned').length, 4);
  const decision = rows.find(row => row.event_type === 'review_decided');
  assert.equal(decision.review_decision, 'return');
  assert.equal(decision.actor_id, users.reviewA);
  assert.equal(decision.recipient_id, users.author);
  const cancelled = rows.filter(row => row.event_type === 'review_cancelled');
  assert.deepEqual(cancelled.map(row => row.recipient_id), [users.reviewB]);
  const submissions = rows.filter(row => row.event_type === 'work_submitted');
  assert.equal(submissions[1].previous_submission_id, submissions[0].submission_id);
  assert.equal(submissions[1].first_submitted_at.toISOString(), submissions[0].occurred_at.toISOString());
  assert.equal(submissions[1].submission_id, second.runtime.stages[0].submissions[1].id);
});

test('review replacement and final approval preserve actual actors, recipients and closeout', async () => {
  const config = configuration();
  config.stages = config.stages.slice(0, 1);
  config.stages[0].reviewers = config.stages[0].reviewers.slice(0, 1);
  let project = await createStarted(config);
  project = await submit(project).promise;
  const round = project.runtime.stages[0].rounds[0];
  project = await run(project, users.planner, 'replace_reviewer', {
    stage_id: config.stages[0].id, round_id: round.id, slot_id: round.slots[0].id,
    substitute_id: users.backup, reason: 'Synthetic coverage'
  });
  const replacedRound = project.runtime.stages[0].rounds[0];
  project = await run(project, users.backup, 'decide', {
    stage_id: config.stages[0].id, round_id: replacedRound.id, slot_id: replacedRound.slots[0].id,
    decision: 'approve'
  });
  const rows = await events(project.id);
  const reassigned = rows.find(row => row.event_type === 'review_reassigned');
  assert.equal(reassigned.previous_recipient_id, users.reviewA);
  assert.equal(reassigned.recipient_id, users.backup);
  assert.equal(reassigned.task_key, `workflow:review:${round.id}:${round.slots[0].id}`);
  const decision = rows.find(row => row.event_type === 'review_decided');
  assert.equal(decision.actor_id, users.backup);
  assert.equal(decision.recipient_id, users.author);
  assert.equal(decision.review_decision, 'approve');
  assert.equal(rows.at(-1).event_type, 'project_closed');
});

test('concurrent submissions on different projects are both durable without a global sequence checkpoint', async () => {
  const [left, right] = await Promise.all([createStarted(), createStarted()]);
  const [leftSubmitted, rightSubmitted] = await Promise.all([submit(left).promise, submit(right).promise]);
  const [leftRows, rightRows] = await Promise.all([events(left.id), events(right.id)]);
  assert.equal(leftRows.filter(row => row.event_type === 'work_submitted').length, 1);
  assert.equal(rightRows.filter(row => row.event_type === 'work_submitted').length, 1);
  assert.equal(leftRows.find(row => row.event_type === 'work_submitted').submission_id,
    leftSubmitted.runtime.stages[0].submissions[0].id);
  assert.equal(rightRows.find(row => row.event_type === 'work_submitted').submission_id,
    rightSubmitted.runtime.stages[0].submissions[0].id);
  assert.notEqual(leftRows.find(row => row.event_type === 'work_submitted').event_id,
    rightRows.find(row => row.event_type === 'work_submitted').event_id);
});

test('a failing private HR receiver rolls back the source command and every evidence row', async () => {
  const project = await createStarted();
  const before = await f.rpc(users.planner, 'detail', [project.id]);
  const sourceBefore = Number((await f.db.query(
    'select count(*) count from uat_private.workflow_event where project_id=$1', [project.id]
  )).rows[0].count);
  const evidenceBefore = (await events(project.id)).length;
  await f.db.exec(`
    create function uat_private.reject_test_hr_receipt() returns trigger
    language plpgsql set search_path='' as $$ begin raise exception 'synthetic_hr_receiver_failure'; end $$;
    create trigger reject_test_hr_receipt after insert on uat_private.workflow_evidence_event
    for each row execute function uat_private.reject_test_hr_receipt();
  `);
  try {
    await assert.rejects(submit(project).promise, error => error.message === 'synthetic_hr_receiver_failure');
  } finally {
    await f.db.exec(`drop trigger reject_test_hr_receipt on uat_private.workflow_evidence_event;
      drop function uat_private.reject_test_hr_receipt()`);
  }
  const after = await f.rpc(users.planner, 'detail', [project.id]);
  assert.equal(after.version, before.version);
  assert.deepEqual(after.runtime, before.runtime);
  assert.equal(Number((await f.db.query(
    'select count(*) count from uat_private.workflow_event where project_id=$1', [project.id]
  )).rows[0].count), sourceBefore);
  assert.equal((await events(project.id)).length, evidenceBefore);
});

test('private evidence is append-only and inaccessible to every application database role', async () => {
  const project = await createStarted();
  const row = (await events(project.id))[0];
  for (const role of ['anon', 'authenticated', 'service_role']) {
    await assert.rejects(f.db.transaction(async tx => {
      await tx.exec(`set local role ${role}`);
      await tx.query('select * from uat_private.workflow_evidence_event');
    }), { code: '42501' });
    await assert.rejects(f.db.transaction(async tx => {
      await tx.exec(`set local role ${role}`);
      await tx.query('delete from uat_private.workflow_evidence_event where event_id=$1', [row.event_id]);
    }), { code: '42501' });
  }
  await assert.rejects(f.db.query(
    "update uat_private.workflow_evidence_event set event_type='project_confirmed' where event_id=$1",
    [row.event_id]
  ), error => error.message === 'workflow_evidence_immutable');
  await assert.rejects(f.db.query(
    'delete from uat_private.workflow_evidence_event where event_id=$1', [row.event_id]
  ), error => error.message === 'workflow_evidence_immutable');
});

test('verified tenant binding affects only future snapshots and arbitrary workflow content is excluded', async () => {
  const before = await createStarted();
  const tenant = randomUUID();
  await f.db.query(`update uat_private.workflow_evidence_source
    set tenant_id=$1,tenant_bound_at=statement_timestamp() where singleton`, [tenant]);
  const after = await createStarted();
  assert.ok((await events(before.id)).every(row => row.tenant_id === null));
  assert.ok((await events(after.id)).every(row => row.tenant_id === tenant));
  const columns = (await f.db.query(`select column_name from information_schema.columns
    where table_schema='uat_private' and table_name='workflow_evidence_event'`)).rows.map(row => row.column_name);
  for (const forbidden of ['actor_name','project_title','stage_title','body','link','artifact_ids','reason','comment','score','password']) {
    assert.equal(columns.includes(forbidden), false);
  }
  const draft = await f.command(users.planner, randomUUID(), 0, 'create', { config: configuration() });
  const count = (await events(draft.id)).length;
  await run(draft, users.planner, 'save_draft', { config: { ...draft.config, brief: 'Changed synthetic draft' } });
  await f.rpc(users.planner, 'list');
  assert.equal((await events(draft.id)).length, count);
  await assert.rejects(f.db.query(`update uat_private.workflow_evidence_source
    set source_instance=$1 where singleton`, [randomUUID()]),
  error => error.message === 'workflow_evidence_source_immutable');
  await assert.rejects(f.db.query(`update uat_private.workflow_evidence_source
    set tenant_id=$1,tenant_bound_at=statement_timestamp() where singleton`, [randomUUID()]),
  error => error.message === 'workflow_evidence_source_already_bound');
  await assert.rejects(f.db.query('delete from uat_private.workflow_evidence_source where singleton'),
    error => error.message === 'workflow_evidence_source_immutable');
});

test('installing the outbox between a returned first submission and revision two preserves proven legacy linkage', async () => {
  const migration = '20261201090034_workflow_evidence_events.sql';
  const legacy = await createWorkflowFixture({ includeMigration: name => name !== migration });
  try {
    const config = configuration();
    config.stages = config.stages.slice(0, 1);
    config.stages[0].reviewers = config.stages[0].reviewers.slice(0, 1);
    const command = (project, actor, action, payload = {}) =>
      legacy.command(actor, project.id, project.version, action, payload);
    let project = await legacy.command(users.planner, randomUUID(), 0, 'create', { config });
    project = await command(project, users.planner, 'start');
    const stage = project.runtime.stages[0];
    project = await command(project, users.author, 'submit', {
      stage_id: stage.id, body: 'Synthetic v1', artifact_ids: []
    });
    const firstSubmission = project.runtime.stages[0].submissions[0];
    const round = project.runtime.stages[0].rounds[0];
    project = await command(project, users.reviewA, 'decide', {
      stage_id: stage.id, round_id: round.id, slot_id: round.slots[0].id,
      decision: 'return', reason: 'Synthetic correction'
    });
    await legacy.db.exec(await readFile(new URL(`../supabase/migrations/${migration}`, import.meta.url), 'utf8'));
    project = await command(project, users.author, 'submit', {
      stage_id: stage.id, body: 'Synthetic v2', artifact_ids: []
    });
    const row = (await legacy.db.query(`select * from uat_private.workflow_evidence_event
      where project_id=$1 and event_type='work_submitted'`, [project.id])).rows[0];
    assert.equal(row.revision, 2);
    assert.equal(row.previous_submission_id, firstSubmission.id);
    assert.equal(row.first_submitted_at.toISOString(), new Date(firstSubmission.submitted_at).toISOString());
    assert.equal(row.submission_id, project.runtime.stages[0].submissions[1].id);
  } finally {
    await legacy.db.close();
  }
});

test('template instances share a server-issued stage key while ad hoc stages remain explicitly unknown', async () => {
  const templateId = randomUUID();
  const templateStage = {
    title: 'Synthetic stage', brief: 'Synthetic brief', deliverable: 'Synthetic output', submission_kind: 'text',
    work_weight: 1, review_weight: 1, min_work_days: 1, min_review_days: 1,
    assignee: { role: 'Writer' }, reviewers: [{ reviewer: { role: 'Reviewer' }, backup: null }]
  };
  const template = { name: 'Synthetic route', job_type: 'Synthetic', stages: [
    templateStage, { ...templateStage, title: 'Synthetic second stage' }
  ] };
  await f.rpc(users.admin, 'template_write', [templateId, 0, 'save', template, randomUUID()]);
  await f.rpc(users.admin, 'template_write', [templateId, 1, 'publish', {}, randomUUID()]);
  const apply = () => f.rpc(users.planner, 'template_apply', [templateId, 1, {
    Writer: users.author, Reviewer: users.reviewA
  }]);
  const firstApplied = await apply();
  const secondApplied = await apply();
  assert.notEqual(firstApplied.stages[0].id, secondApplied.stages[0].id);
  assert.equal(firstApplied.stages[0].template_stage_key, secondApplied.stages[0].template_stage_key);
  assert.equal(firstApplied.stages[0].template_stage_key, `${templateId}:1:1`);
  const materialize = applied => createStarted({
    ...configuration(), stages: applied.stages, template_source: applied.template
  });
  const [first, second, adHoc] = await Promise.all([
    materialize(firstApplied), materialize(secondApplied), createStarted()
  ]);
  const firstAssignment = (await events(first.id)).find(row => row.event_type === 'work_assigned');
  const secondAssignment = (await events(second.id)).find(row => row.event_type === 'work_assigned');
  const adHocAssignment = (await events(adHoc.id)).find(row => row.event_type === 'work_assigned');
  assert.notEqual(firstAssignment.stage_id, secondAssignment.stage_id);
  assert.equal(firstAssignment.template_stage_key, `${templateId}:1:1`);
  assert.equal(secondAssignment.template_stage_key, firstAssignment.template_stage_key);
  assert.equal(adHocAssignment.template_stage_key, null);
  const forged = structuredClone(firstApplied);
  [forged.stages[0].template_stage_key, forged.stages[1].template_stage_key] =
    [forged.stages[1].template_stage_key, forged.stages[0].template_stage_key];
  await assert.rejects(f.command(users.planner, randomUUID(), 0, 'create', {
    config: { ...configuration(), stages: forged.stages, template_source: forged.template }
  }), { code: '22023' });
  const reordered = structuredClone(firstApplied);
  reordered.stages.reverse();
  const reorderedDraft = await f.command(users.planner, randomUUID(), 0, 'create', {
    config: { ...configuration(), stages: reordered.stages, template_source: reordered.template }
  });
  assert.deepEqual(reorderedDraft.config.stages.map(stage => stage.template_stage_key),
    reordered.stages.map(stage => stage.template_stage_key));
});

