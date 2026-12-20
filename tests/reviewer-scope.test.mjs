import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createWorkflowFixture, configuration, users } from './helpers/project-workflow-fixture.mjs'

test('only the assigned reviewer can return a submitted draft across two projects', async () => {
  const { db, rpc, command } = await createWorkflowFixture()
  try {
    async function launch(reviewer) {
      const config = configuration()
      for (const stage of config.stages) {
        stage.reviewers = [{ id: randomUUID(), reviewer_id: reviewer, backup_id: null }]
      }
      const created = await command(users.planner, randomUUID(), 0, 'create', { config })
      return command(users.planner, created.id, created.version, 'start')
    }
    const a = await launch(users.reviewA)
    const b = await launch(users.reviewB)
    assert.notEqual(a.id, b.id)
    const current = p => p.runtime.stages[p.runtime.current_index]
    const first = await command(users.author, a.id, a.version, 'submit', {
      stage_id: current(a).id, body: 'Other draft', artifact_ids: []
    })
    const submitted = await command(users.author, b.id, b.version, 'submit', {
      stage_id: current(b).id, body: 'Synthetic draft', artifact_ids: []
    })
    function ballot(project) {
      const stage = current(project)
      const round = stage.rounds.at(-1)
      return { stage_id: stage.id, round_id: round.id, slot_id: round.slots[0].id,
        decision: 'return', reason: 'Revise the first cut' }
    }
    const decide = (reviewer, project, patch = {}) =>
      command(reviewer, project.id, project.version, 'decide', { ...ballot(project), ...patch })
    const read = id => rpc(users.planner, 'detail', [id])
    const sameState = (before, after) => {
      for (const field of ['version', 'runtime', 'history', 'status']) {
        assert.ok(Object.hasOwn(before, field), field)
        assert.deepEqual(after[field], before[field], field)
      }
    }
    assert.equal((await rpc(users.reviewA, 'detail', [a.id])).id, a.id)
    const beforeA = await read(a.id)
    const beforeB = await read(b.id)
    await assert.rejects(rpc(users.reviewA, 'detail', [b.id]), { code: '42501' })
    await assert.rejects(decide(users.reviewA, submitted), { code: '42501' })
    await assert.rejects(rpc(users.reviewB, 'detail', [a.id]), { code: '42501' })
    await assert.rejects(decide(users.reviewB, first), { code: '42501' })
    for (const [reviewer, own, other] of [[users.reviewA, first, submitted], [users.reviewB, submitted, first]]) {
      for (const field of ['round_id', 'slot_id']) {
        assert.notEqual(ballot(own)[field], ballot(other)[field])
        await assert.rejects(decide(reviewer, own, { [field]: ballot(other)[field] }), { code: 'PT409' })
      }
    }
    sameState(beforeA, await read(a.id))
    sameState(beforeB, await read(b.id))
    const accepted = await decide(users.reviewB, submitted)
    assert.equal(current(accepted).rounds.at(-1).status, 'returned')
    const afterB = await read(b.id)
    assert.equal(afterB.version, beforeB.version + 1)
    assert.equal(current(afterB).rounds.at(-1).status, 'returned')
    sameState(beforeA, await read(a.id))
    assert.equal(current(await decide(users.reviewA, first)).rounds.at(-1).status, 'returned')
  } finally {
    await db.close()
  }
})
