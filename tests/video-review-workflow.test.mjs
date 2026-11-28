import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { createWorkflowFixture, configuration, setupKey, users } from './helpers/project-workflow-fixture.mjs';
import { reviewDeepLink, reviewVideoKey, uploadReviewVideo } from '../public/workflows.js';

let db;
let command;
let as;

const invalid = error => error?.code === '22023' && error?.message === 'workflow_invalid';
const probe = {
  container: 'mp4', video_codec: 'h264', audio_codec: 'aac', width: 1920, height: 1080,
  fps_num: 30, fps_den: 1, constant_frame_rate: true, duration_ms: 20_000,
};

before(async () => ({ db, command, as } = await createWorkflowFixture()));
after(() => db?.close());

function reviewRpc(user, name, args = [], headers = {}) {
  return as(user, async tx => {
    await tx.query("select set_config('request.headers',$1,true)", [JSON.stringify(headers)]);
    const placeholders = args.map((_, index) => '$' + (index + 1)).join(',');
    return (await tx.query(`select public.uat_review_${name}(${placeholders}) as value`, args)).rows[0].value;
  });
}

async function videoProject() {
  const config = configuration();
  config.stages[0].review_video = true;
  const projectId = randomUUID();
  let project = await command(users.planner, projectId, 0, 'create', { config });
  return command(users.planner, projectId, project.version, 'start', {});
}

async function committedVideo(project, suffix = 'a') {
  const stageId = project.runtime.stages[project.runtime.current_index].id;
  const artifactId = randomUUID();
  await reviewRpc(users.author, 'media_reserve', [project.id, stageId, artifactId, `draft-${suffix}.mp4`, 2048, null]);
  return reviewRpc(users.outsider, 'media_commit', [artifactId, randomUUID(), suffix.repeat(64), 2048, probe], {
    'x-review-media-key': setupKey,
  });
}

test('a video-review stage accepts exactly one committed LAN MP4 and rejects missing, WebM, pending, or second video', async () => {
  let project = await videoProject();
  const stageId = project.runtime.stages[project.runtime.current_index].id;
  await assert.rejects(command(users.author, project.id, project.version, 'submit', {
    stage_id: stageId, body: 'draft without review media', artifact_ids: [],
  }), invalid);

  const pendingId = randomUUID();
  await reviewRpc(users.author, 'media_reserve', [project.id, stageId, pendingId, 'pending.mp4', 2048, null]);
  await assert.rejects(command(users.author, project.id, project.version, 'submit', {
    stage_id: stageId, body: 'pending', artifact_ids: [pendingId], review_artifact_id: pendingId,
  }), invalid);

  const video = await committedVideo(project);
  const webm = randomUUID();
  await db.query(`insert into uat_private.workflow_artifact
    (id,project_id,stage_id,owner_id,path,filename,mime_type,byte_size,sha256_hex,uploaded)
    values($1,$2,$3,$4,$5,'other.webm','video/webm',12,$6,true)`,
    [webm, project.id, stageId, users.author, `${project.id}/${webm}`, 'b'.repeat(64)]);
  await assert.rejects(command(users.author, project.id, project.version, 'submit', {
    stage_id: stageId, body: 'webm included', artifact_ids: [video.id, webm], review_artifact_id: video.id,
  }), invalid);

  const second = await committedVideo(project, 'c');
  await assert.rejects(command(users.author, project.id, project.version, 'submit', {
    stage_id: stageId, body: 'two videos', artifact_ids: [video.id, second.id], review_artifact_id: video.id,
  }), invalid);

  project = await command(users.author, project.id, project.version, 'submit', {
    stage_id: stageId, body: 'review this cut', artifact_ids: [video.id], review_artifact_id: video.id,
  });
  assert.equal(project.runtime.stages[0].submissions.at(-1).artifact_ids[0], video.id);
  assert.equal((await db.query('select count(*)::int as count from uat_private.review_scope where artifact_id=$1', [video.id])).rows[0].count, 1);

  const returnedStage = project.runtime.stages[0];
  const returnedRound = returnedStage.rounds.at(-1);
  project = await command(users.reviewA, project.id, project.version, 'decide', {
    stage_id: returnedStage.id, round_id: returnedRound.id, slot_id: returnedRound.slots[0].id,
    decision: 'return', reason: 'new revision required',
  });
  await assert.rejects(command(users.author, project.id, project.version, 'submit', {
    stage_id: stageId, body: 'must not reuse old media', artifact_ids: [video.id], review_artifact_id: video.id,
  }), error => invalid(error) || error?.code === '23505' || error?.code === 'PT409');
});

test('an active dependency branch commits the exact stage, revision and LAN artifact while its sibling remains assigned', async () => {
  const config = configuration();
  const [plot, first, video] = config.stages;
  config.stage_flow = 'dependencies';
  plot.depends_on = [];
  first.depends_on = [plot.id];
  video.depends_on = [plot.id];
  video.assignee_id = users.backup;
  video.review_video = true;
  let project = await command(users.planner, randomUUID(), 0, 'create', {config});
  const run = (user, action, body) => command(user, project.id, project.version, action, body);
  project = await run(users.planner, 'start', {});
  project = await run(users.author, 'submit', {stage_id:plot.id,body:'Plot',artifact_ids:[]});
  const approval = project.runtime.stages[0].rounds.at(-1);
  for (const slot of approval.slots) {
    project = await run(slot.reviewer_id, 'decide', {stage_id:plot.id,round_id:approval.id,slot_id:slot.id,decision:'approve'});
  }
  assert.equal(project.runtime.stages[project.runtime.current_index].id, first.id);
  const id = randomUUID();
  await assert.rejects(reviewRpc(users.successor,'media_reserve',[project.id,video.id,id,'branch.mp4',2048,null]), {code:'42501'});
  await reviewRpc(users.backup,'media_reserve',[project.id,video.id,id,'branch.mp4',2048,null]);
  await reviewRpc(users.outsider,'media_commit',[id,randomUUID(),'d'.repeat(64),2048,probe], {'x-review-media-key':setupKey});
  project = await run(users.backup,'submit',{stage_id:video.id,body:'Cut',artifact_ids:[id],review_artifact_id:id});
  assert.equal(project.runtime.stages.find(stage=>stage.id===first.id).status,'assigned');
  const revision = project.runtime.stages.find(stage=>stage.id===video.id).submissions.at(-1);
  const {scope} = await reviewRpc(users.reviewA,'resolve',[project.id,revision.id]);
  assert.deepEqual([scope.stage_id,scope.submission_id,scope.artifact_id],[video.id,revision.id,id]);
});

test('video upload sequencing reuses its reservation after a lost response and never accepts WebM or a second file', async () => {
  const file = new File(['review-video'], 'draft-v2.mp4', { type: 'video/mp4', lastModified: 42 });
  const uploads = new Map();
  const calls = [];
  let committed = false;
  const request = async (_path, method, body) => {
    calls.push([method, body]);
    return committed
      ? { artifact: { id: body.id, media_state: 'committed', uploaded: true }, committed: true }
      : { artifact: { id: body.id, media_state: 'reserved', uploaded: false }, agent_origin: 'https://media.test', ticket: 'ticket' };
  };
  const transfer = async ({ url, token, body, onProgress }) => {
    assert.equal(url, `https://media.test/v1/media/${calls[0][1].id}`);
    assert.equal(token, 'ticket');
    assert.equal(body, file);
    onProgress(body.size, body.size);
    committed = true;
    throw new Error('response lost after Agent commit');
  };
  const progress = [];
  await assert.rejects(uploadReviewVideo(request, uploads, randomUUID(), randomUUID(), file,
    { makeId: () => randomUUID(), transfer, onProgress: (...value) => progress.push(value) }), /response lost/);
  const artifactId = calls[0][1].id;
  assert.equal(await uploadReviewVideo(request, uploads, calls[0][1].project_id, calls[0][1].stage_id, file,
    { makeId: () => randomUUID(), transfer: () => { throw new Error('must not upload twice'); } }), artifactId);
  assert.deepEqual(progress, [[file.size, file.size]]);
  await assert.rejects(uploadReviewVideo(request, uploads, randomUUID(), randomUUID(),
    new File(['x'], 'draft.webm', { type: 'video/webm' })), /MP4/);
});

test('the same file receives a distinct durable artifact identity for each workflow revision', () => {
  const file = new File(['same-cut'], 'draft.mp4', { type: 'video/mp4', lastModified: 42 });
  const projectId = randomUUID();
  const stageId = randomUUID();
  assert.notEqual(reviewVideoKey(projectId, stageId, file, 'revision-1'), reviewVideoKey(projectId, stageId, file, 'revision-2'));
  assert.equal(reviewVideoKey(projectId, stageId, file, 'revision-1'), reviewVideoKey(projectId, stageId, file, 'revision-1'));
});

test('a definitively expired Agent reservation is discarded before the upload is retried', async () => {
  const file = new File(['same-cut'], 'draft.mp4', { type: 'video/mp4', lastModified: 42 });
  const uploads = new Map();
  const persisted = new Map();
  const persistence = { getItem: key => persisted.get(key), setItem: (key, value) => persisted.set(key, value), removeItem: key => persisted.delete(key) };
  const ids = [randomUUID(), randomUUID()];
  const reservedIds = [];
  const projectId = randomUUID();
  const stageId = randomUUID();
  const request = async (_path, _method, body) => {
    reservedIds.push(body.id);
    return { artifact: { id: body.id, media_state: 'reserved' }, agent_origin: 'https://media.test', ticket: 'ticket' };
  };
  let attempt = 0;
  await assert.rejects(uploadReviewVideo(request, uploads, projectId, stageId, file, {
    makeId: () => ids.shift(), persistence, transfer: async () => ({ state: attempt++ === 0 ? 'expired' : 'committed' }),
  }), /reservation/);
  await uploadReviewVideo(request, uploads, projectId, stageId, file, {
    makeId: () => ids.shift(), persistence, transfer: async () => ({ state: 'committed' }),
  });
  assert.notEqual(reservedIds[0], reservedIds[1]);
});

test('a 202 upload that expires in the background rotates its persisted UUID after a page refresh', async () => {
  const file = new File(['background-expiry'], 'draft.mp4', { type: 'video/mp4', lastModified: 84 });
  const projectId = randomUUID(); const stageId = randomUUID();
  const firstId = randomUUID(); const replacementId = randomUUID(); const ids = [firstId, replacementId];
  const persisted = new Map();
  const persistence = { getItem: key => persisted.get(key), setItem: (key, value) => persisted.set(key, value), removeItem: key => persisted.delete(key) };
  let expired = false;
  const request = async (_path, _method, body) => {
    if (body.id === firstId && expired) return {
      artifact: { id: firstId, media_state: 'expired', uploaded: false }, expired: true,
    };
    return { artifact: { id: body.id, media_state: 'reserved' }, agent_origin: 'https://media.test', ticket: 'ticket' };
  };
  await assert.rejects(uploadReviewVideo(request, new Map(), projectId, stageId, file, {
    makeId: () => ids.shift(), persistence, transfer: async () => ({ state: 'commit_pending' }),
  }), /กำลังรอ/);
  expired = true;
  const refreshedUploads = new Map();
  await assert.rejects(uploadReviewVideo(request, refreshedUploads, projectId, stageId, file, {
    makeId: () => ids.shift(), persistence, transfer: async () => { throw new Error('expired reservation must not upload'); },
  }), /หมดอายุ/);
  const replacement = await uploadReviewVideo(request, refreshedUploads, projectId, stageId, file, {
    makeId: () => ids.shift(), persistence, transfer: async () => ({ state: 'committed' }),
  });
  assert.equal(replacement, replacementId);
});

test('workflow UI exposes review-video configuration, progress, and canonical review deep links', async () => {
  const source = await readFile(new URL('../public/workflows.js', import.meta.url), 'utf8');
  assert.match(source, /name="review_video"/);
  assert.match(source, /wf-video-progress/);
  assert.match(source, /stage\.submission_kind !== 'text' && !stage\.review_video/);
  assert.match(source, /attemptKey:\s*String\(live\.submissions\?\.length/);
  assert.match(source, /reserved\.expired === true/);
  assert.equal(reviewDeepLink('10000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000002'),
    '/review.html?project=10000000-0000-4000-8000-000000000001&submission=10000000-0000-4000-8000-000000000002');
  assert.equal(reviewDeepLink('../escape', 'bad'), '');
});
