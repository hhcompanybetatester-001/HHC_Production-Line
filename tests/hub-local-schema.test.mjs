import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { configuration, createWorkflowFixture, users } from './helpers/project-workflow-fixture.mjs';

const singleLine = [
  '20261125025100_uat_workflow_stage_draft.sql',
  '20261125025500_uat_workflow_dependencies.sql',
];
const reviewReturn = '20261128142000_uat_review_return_threads.sql';

test('the 5a53a4f schema upgrades with Single Line and Review return threads while preserving existing workflows', async () => {
  const fixture = await createWorkflowFixture({
    includeMigration: name => name <= '20261128133000_uat_review_hardening.sql' && !singleLine.includes(name),
  });
  const { as, command, db } = fixture;
  try {
    const objectExists = async name => (await db.query('select to_regclass($1) is not null as exists', [name])).rows[0].exists;
    assert.equal(await objectExists('uat_private.review_scope'), true);
    assert.equal(await objectExists('uat_private.workflow_stage_draft'), false);

    const id = randomUUID();
    const config = configuration();
    config.stages[0].review_video = true;
    const draft = await command(users.planner, id, 0, 'create', { config });
    const active = await command(users.planner, id, draft.version, 'start');
    const stage = active.runtime.stages[0].id;
    const query = (statement, values) => as(users.author, async tx => (await tx.query(statement, values)).rows[0].value);
    const before = await query('select public.uat_workflow_detail($1) as value', [id]);

    for (const file of [...singleLine, reviewReturn]) {
      await db.exec(await readFile(new URL('../supabase/migrations/' + file, import.meta.url), 'utf8'));
    }

    const after = await query('select public.uat_workflow_detail($1) as value', [id]);
    assert.equal(after.version, before.version);
    assert.deepEqual(after.runtime, before.runtime);
    assert.deepEqual(after.plan, before.plan);
    assert.equal(after.plan.stages[0].review_video, true);
    const saved = await query('select public.uat_workflow_stage_draft_save($1,$2,$3,$4) as value', [id, stage, 0, 'local draft']);
    assert.equal(saved.version, 1);
    await assert.rejects(command(users.author, id, active.version, 'submit', {
      stage_id: stage, body: 'requires Review media', artifact_ids: [],
    }), error => error.code === '22023' && error.message === 'workflow_invalid');
    const retained = await query('select public.uat_workflow_stage_draft_read($1,$2) as value', [id, stage]);
    assert.equal(retained.version, 1);
    assert.equal(retained.body, 'local draft');

    const legacyId = randomUUID();
    const legacyConfig = configuration();
    const legacy = await command(users.planner, legacyId, 0, 'create', { config: legacyConfig });
    const started = await command(users.planner, legacyId, legacy.version, 'start');
    const legacyStage = started.runtime.stages[0].id;
    const submitted = await command(users.author, legacyId, started.version, 'submit', {
      stage_id: legacyStage, body: 'legacy text only', artifact_ids: [],
    });
    const [round] = submitted.runtime.stages[0].rounds;
    const returnPayload = { stage_id: legacyStage, round_id: round.id, slot_id: round.slots[0].id, decision: 'return', reason: 'Revise text' };
    await assert.rejects(command(users.reviewA, legacyId, submitted.version, 'decide', {
      ...returnPayload, review_thread_ids: [randomUUID()],
    }), error => error.code === '22023' && error.message === 'workflow_invalid');
    const returned = await command(users.reviewA, legacyId, submitted.version, 'decide', returnPayload);
    assert.equal(returned.runtime.stages[0].status, 'assigned');
  } finally {
    await db.close();
  }
});
