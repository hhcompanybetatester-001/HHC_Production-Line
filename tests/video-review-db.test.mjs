import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { createWorkflowFixture, configuration, setupKey, users } from './helpers/project-workflow-fixture.mjs';

let db;
let rpc;
let command;
let as;

const forbidden = { code: '42501' };
const conflict = { code: 'PT409' };
const invalid = error => error?.code === '22023' && error?.message === 'workflow_invalid';

before(async () => {
  ({ db, rpc, command, as } = await createWorkflowFixture());
});

after(() => db?.close());

function reviewRpc(user, name, args = [], headers = {}) {
  if (!/^\w+$/.test(name)) throw new Error('invalid review RPC name');
  return as(user, async tx => {
    await tx.query("select set_config('request.headers',$1,true)", [JSON.stringify(headers)]);
    const placeholders = args.map((_, index) => '$' + (index + 1)).join(',');
    return (await tx.query(`select public.uat_review_${name}(${placeholders}) as value`, args)).rows[0].value;
  });
}

async function internalReviewRpc(name, args = [], headers = {}) {
  return db.transaction(async tx => {
    await tx.exec('set local role anon');
    await tx.query("select set_config('request.headers',$1,true)", [JSON.stringify(headers)]);
    const placeholders = args.map((_, index) => '$' + (index + 1)).join(',');
    return (await tx.query(`select public.uat_review_${name}(${placeholders}) as value`, args)).rows[0].value;
  });
}

async function startVideoProject() {
  const config = configuration();
  config.stages[0].submission_kind = 'file';
  const id = randomUUID();
  let project = await command(users.planner, id, 0, 'create', { config });
  project = await command(users.planner, id, project.version, 'start', {});
  return project;
}

function active(project) {
  return project.runtime.stages[project.runtime.current_index];
}

function votePayload(project, slotIndex, decision = 'approve', reason = '') {
  const stage = active(project);
  const round = stage.rounds.at(-1);
  return {
    stage_id: stage.id,
    round_id: round.id,
    slot_id: round.slots[slotIndex].id,
    decision,
    reason,
  };
}

const validProbe = Object.freeze({
  container: 'mp4',
  video_codec: 'h264',
  audio_codec: 'aac',
  width: 1080,
  height: 1920,
  fps_num: 30,
  fps_den: 1,
  constant_frame_rate: true,
  duration_ms: 12_500,
});

async function commitVideo(project, suffix = 'a') {
  const artifactId = randomUUID();
  const commitId = randomUUID();
  const digest = suffix.repeat(64);
  const bytes = 1024 + suffix.charCodeAt(0);
  const stageId = active(project).id;
  const reservation = await reviewRpc(users.author, 'media_reserve', [
    project.id,
    stageId,
    artifactId,
    `draft-${suffix}.mp4`,
    bytes,
    null,
  ]);
  assert.equal(reservation.storage_kind, 'lan');
  assert.equal(reservation.media_state, 'reserved');
  const committed = await internalReviewRpc('media_commit', [
    artifactId,
    commitId,
    digest,
    bytes,
    validProbe,
  ], { 'x-review-media-key': setupKey });
  assert.equal(committed.media_state, 'committed');
  assert.equal(committed.uploaded, true);
  return committed;
}

async function submitVideo(project, artifact) {
  return command(users.author, project.id, project.version, 'submit', {
    stage_id: active(project).id,
    artifact_ids: [artifact.id],
  });
}

async function scopeFor(user, project) {
  const submissionId = active(project).submissions.at(-1).id;
  return reviewRpc(user, 'resolve', [project.id, submissionId]);
}

test('a committed LAN MP4 materializes one immutable actor-scoped review scope', async () => {
  let project = await startVideoProject();
  const video = await commitVideo(project);

  await assert.rejects(
    internalReviewRpc('media_commit', [video.id, randomUUID(), video.sha256_hex, video.byte_size, validProbe]),
    forbidden,
  );
  await assert.rejects(
    internalReviewRpc('media_commit', [video.id, randomUUID(), video.sha256_hex, video.byte_size, { ...validProbe, video_codec: 'vp9' }], { 'x-review-media-key': setupKey }),
    invalid,
  );

  project = await submitVideo(project, video);
  const reviewerScope = await scopeFor(users.reviewA, project);
  const editorScope = await scopeFor(users.author, project);
  assert.equal(reviewerScope.scope.project_id, project.id);
  assert.equal(reviewerScope.scope.stage_id, active(project).id);
  assert.equal(reviewerScope.scope.submission_id, active(project).submissions.at(-1).id);
  assert.equal(reviewerScope.scope.round_id, active(project).rounds.at(-1).id);
  assert.equal(reviewerScope.scope.artifact_id, video.id);
  assert.equal(reviewerScope.scope.revision_number, 1);
  assert.equal(reviewerScope.scope.status, 'pending');
  assert.equal(reviewerScope.capabilities.create_root, true);
  assert.equal(editorScope.capabilities.create_root, false);
  assert.equal(editorScope.capabilities.reply, true);
  await assert.rejects(scopeFor(users.outsider, project), forbidden);

  const rows = (await db.query('select project_id,stage_id,submission_id,round_id,artifact_id,revision_number from uat_private.review_scope where id=$1', [reviewerScope.scope.id])).rows;
  assert.equal(rows.length, 1);
  await assert.rejects(
    db.query('update uat_private.review_scope set submission_id=$1 where id=$2', [randomUUID(), reviewerScope.scope.id]),
    /review_scope_identity_immutable/,
  );
});

test('workflow Return records only a real scoped root UUID separately from its display reason', async () => {
  let project = await startVideoProject();
  project = await submitVideo(project, await commitVideo(project));
  const {scope} = await scopeFor(users.reviewA, project);
  const created = await reviewRpc(users.reviewA, 'mutate',
    [scope.id, scope.version, 'root', { id:randomUUID(), body:'feedback', frame_ms:0, frame_index:0, blocking:false }, randomUUID()]);
  const root = created.result.comment.id;
  const payload = votePayload(project, 0, 'return', 'แก้จังหวะท้ายคลิป');
  await assert.rejects(command(users.reviewA,project.id,project.version,'decide',
    {...payload,review_thread_ids:[randomUUID()]}), invalid);
  project = await command(users.reviewA,project.id,project.version,'decide',{...payload,review_thread_ids:[root]});
  const audit = project.history.find(event=>event.type==='returned');
  assert.equal(audit.detail.reason,payload.reason);
  assert.deepEqual(audit.detail.review_thread_ids,[root]);
});

test('expiry and commit callbacks serialize so a lost committed acknowledgement can never delete the video', async () => {
  const project = await startVideoProject();
  const stageId = active(project).id;
  const reserve = async suffix => {
    const id = randomUUID(); const bytes = 2048; const digest = suffix.repeat(64); const commitId = randomUUID();
    await reviewRpc(users.author, 'media_reserve', [project.id, stageId, id, `race-${suffix}.mp4`, bytes, null]);
    return { id, bytes, digest, commitId };
  };
  const expired = await reserve('7');
  const expiredRow = await internalReviewRpc('media_expire', [expired.id, expired.commitId, expired.digest, expired.bytes], { 'x-review-media-key': setupKey });
  assert.equal(expiredRow.media_state, 'expired');
  const expiredRetry = await reviewRpc(users.author, 'media_reserve', [project.id, stageId, expired.id, 'race-7.mp4', expired.bytes, null]);
  assert.equal(expiredRetry.media_state, 'expired');
  await assert.rejects(internalReviewRpc('media_commit', [expired.id, expired.commitId, expired.digest, expired.bytes, validProbe], { 'x-review-media-key': setupKey }), conflict);

  const won = await reserve('8');
  const committed = await internalReviewRpc('media_commit', [won.id, won.commitId, won.digest, won.bytes, validProbe], { 'x-review-media-key': setupKey });
  const retried = await internalReviewRpc('media_expire', [won.id, won.commitId, won.digest, won.bytes], { 'x-review-media-key': setupKey });
  assert.equal(retried.media_state, 'committed');
  assert.equal(retried.media_commit_id, committed.media_commit_id);
  assert.equal(retried.sha256_hex, committed.sha256_hex);
});

test('root, reply, completion, edit, delete, reaction, cursor and receipts preserve role boundaries and event order', async () => {
  let project = await startVideoProject();
  project = await submitVideo(project, await commitVideo(project, 'b'));
  let snapshot = await scopeFor(users.reviewA, project);
  const scopeId = snapshot.scope.id;
  const rootId = randomUUID();
  const rootKey = randomUUID();
  const rootPayload = {
    id: rootId,
    body: 'โลโก้กระโดดตรงเฟรมนี้ #brand @author',
    frame_ms: 1240,
    frame_index: 37,
    blocking: true,
    annotation: { type: 'rect', x: 0.2, y: 0.3, width: 0.4, height: 0.2 },
  };

  await assert.rejects(
    reviewRpc(users.author, 'mutate', [scopeId, snapshot.scope.version, 'root', rootPayload, randomUUID()]),
    forbidden,
  );
  const root = await reviewRpc(users.reviewA, 'mutate', [scopeId, snapshot.scope.version, 'root', rootPayload, rootKey]);
  assert.equal(root.result.comment.id, rootId);
  assert.equal(root.result.comment.blocking, true);
  assert.equal(root.event_cursor > 0, true);
  assert.deepEqual(
    await reviewRpc(users.reviewA, 'mutate', [scopeId, snapshot.scope.version, 'root', rootPayload, rootKey]),
    root,
  );
  await assert.rejects(
    reviewRpc(users.reviewA, 'mutate', [scopeId, snapshot.scope.version, 'root', { ...rootPayload, body: 'changed retry' }, rootKey]),
    conflict,
  );

  const replyId = randomUUID();
  const reply = await reviewRpc(users.author, 'mutate', [scopeId, root.scope_version, 'reply', {
    id: replyId,
    parent_id: rootId,
    body: 'รับทราบครับ กำลังแก้ไข',
  }, randomUUID()]);
  assert.equal(reply.result.comment.parent_id, rootId);
  assert.equal(reply.result.comment.blocking, false);
  await assert.rejects(
    reviewRpc(users.author, 'mutate', [scopeId, reply.scope_version, 'complete', { comment_id: rootId }, randomUUID()]),
    forbidden,
  );

  const reacted = await reviewRpc(users.author, 'mutate', [scopeId, reply.scope_version, 'react', {
    comment_id: rootId,
    emoji: '👍',
    active: true,
  }, randomUUID()]);
  assert.equal(reacted.result.active, true);
  const edited = await reviewRpc(users.author, 'mutate', [scopeId, reacted.scope_version, 'edit', {
    comment_id: replyId,
    body: 'รับทราบครับ แก้ไขแล้ว',
  }, randomUUID()]);
  assert.equal(edited.result.comment.edited_at !== null, true);
  const completed = await reviewRpc(users.reviewA, 'mutate', [scopeId, edited.scope_version, 'complete', {
    comment_id: rootId,
  }, randomUUID()]);
  assert.equal(completed.result.comment.completed_by, users.reviewA);

  const cursor = await reviewRpc(users.reviewA, 'mutate', [scopeId, completed.scope_version, 'cursor', {
    event_cursor: completed.event_cursor,
  }, randomUUID()]);
  assert.equal(cursor.result.event_cursor, completed.event_cursor);
  const deleted = await reviewRpc(users.author, 'mutate', [scopeId, cursor.scope_version, 'delete', {
    comment_id: replyId,
  }, randomUUID()]);
  assert.equal(deleted.result.comment.deleted_at !== null, true);

  snapshot = await reviewRpc(users.reviewA, 'snapshot', [scopeId, 0, 50, 20]);
  assert.equal(snapshot.roots.length, 1);
  assert.equal(snapshot.roots[0].id, rootId);
  assert.equal(snapshot.roots[0].replies[0].body, null);
  assert.equal(snapshot.roots[0].replies[0].deleted_at !== null, true);
  assert.deepEqual(snapshot.roots[0].reactions, [{ emoji: '👍', count: 1, reacted: false }]);
  assert.equal(snapshot.unread_count, 1);

  const delta = await reviewRpc(users.reviewA, 'delta', [scopeId, 0, 100]);
  assert.deepEqual(delta.events.map(event => event.cursor), [...delta.events.map(event => event.cursor)].sort((a, b) => a - b));
  assert.equal(delta.events.some(event => event.type === 'comment_created' && event.comment_id === rootId), true);
  assert.equal(delta.has_more, false);
  const hydrated = await reviewRpc(users.reviewA, 'hydrate', [scopeId, [rootId, replyId]]);
  assert.deepEqual(hydrated.comments.map(comment => comment.id).sort(), [rootId, replyId].sort());
});

test('root pagination is bounded and hydration cannot cross a review scope', async () => {
  let firstProject = await startVideoProject();
  firstProject = await submitVideo(firstProject, await commitVideo(firstProject, 'c'));
  let first = await scopeFor(users.reviewA, firstProject);
  const firstIds = [];
  for (let index = 0; index < 3; index += 1) {
    const id = randomUUID();
    firstIds.push(id);
    first = await reviewRpc(users.reviewA, 'mutate', [first.scope?.id ?? first.result?.comment?.scope_id ?? (await scopeFor(users.reviewA, firstProject)).scope.id,
      first.scope?.version ?? first.scope_version,
      'root', { id, body: `Root ${index}`, frame_ms: index * 1000, frame_index: index * 30, blocking: false }, randomUUID()]);
  }
  const firstScope = await scopeFor(users.reviewA, firstProject);
  const pageOne = await reviewRpc(users.reviewA, 'snapshot', [firstScope.scope.id, 0, 2, 2]);
  assert.equal(pageOne.roots.length, 2);
  assert.equal(pageOne.has_more_roots, true);
  const pageTwo = await reviewRpc(users.reviewA, 'snapshot', [firstScope.scope.id, pageOne.next_root_after, 2, 2]);
  assert.equal(pageTwo.roots.length, 1);
  assert.equal(pageTwo.has_more_roots, false);
  await assert.rejects(reviewRpc(users.reviewA, 'snapshot', [firstScope.scope.id, 0, 201, 2]), invalid);

  let secondProject = await startVideoProject();
  secondProject = await submitVideo(secondProject, await commitVideo(secondProject, 'd'));
  const secondScope = await scopeFor(users.reviewA, secondProject);
  await assert.rejects(reviewRpc(users.reviewA, 'hydrate', [secondScope.scope.id, [firstIds[0]]]), forbidden);
});

test('current blocking roots serialize approval while an old returned revision never blocks the replacement', async () => {
  let project = await startVideoProject();
  project = await submitVideo(project, await commitVideo(project, 'e'));
  let scope = await scopeFor(users.reviewA, project);
  const blockingId = randomUUID();
  const blocker = await reviewRpc(users.reviewA, 'mutate', [scope.scope.id, scope.scope.version, 'root', {
    id: blockingId,
    body: 'แก้สีสินค้าก่อนอนุมัติ',
    frame_ms: 500,
    frame_index: 15,
    blocking: true,
  }, randomUUID()]);

  await assert.rejects(
    command(users.reviewA, project.id, project.version, 'decide', votePayload(project, 0)),
    invalid,
  );
  const unchanged = await rpc(users.reviewA, 'detail', [project.id]);
  assert.equal(active(unchanged).rounds.at(-1).slots[0].status, 'pending');

  project = await command(users.reviewB, project.id, project.version, 'decide', votePayload(project, 1, 'return', 'แก้ตามคอมเมนต์'));
  scope = await reviewRpc(users.reviewB, 'resolve', [project.id, active(project).submissions[0].id]);
  assert.equal(scope.scope.status, 'returned');
  assert.equal(scope.scope.returned_owner_id, users.reviewB);
  assert.equal(scope.capabilities.complete_root, true);

  const ownEdit = await reviewRpc(users.reviewA, 'mutate', [scope.scope.id, scope.scope.version, 'edit', {
    comment_id: blockingId, body: 'แก้ข้อความเดิมของตัวเองได้ แต่ไม่มีสิทธิ์คุมรอบแล้ว',
  }, randomUUID()]);
  for (const [operation, payload] of [
    ['root', { id: randomUUID(), body: 'ห้ามสร้าง root หลัง Return', frame_ms: 1, frame_index: 0, blocking: true }],
    ['reply', { id: randomUUID(), parent_id: blockingId, body: 'อดีต reviewer ต้อง view-only' }],
    ['react', { comment_id: blockingId, emoji: '👍', active: true }],
    ['complete', { comment_id: blockingId }],
  ]) await assert.rejects(reviewRpc(users.reviewA, 'mutate', [scope.scope.id, ownEdit.scope_version, operation, payload, randomUUID()]), forbidden);
  await assert.rejects(reviewRpc(users.reviewA, 'attachment_reserve', [
    scope.scope.id, blockingId, randomUUID(), 'late-evidence.png', 'image/png', 1, '6'.repeat(64),
  ]), forbidden);
  const editorReply = await reviewRpc(users.author, 'mutate', [scope.scope.id, ownEdit.scope_version, 'reply', {
    id: randomUUID(), parent_id: blockingId, body: 'Editor ยังตอบกลับในช่วงแก้ไขได้',
  }, randomUUID()]);
  const returnedComplete = await reviewRpc(users.reviewB, 'mutate', [scope.scope.id, editorReply.scope_version, 'complete', { comment_id: blockingId }, randomUUID()]);
  assert.equal(returnedComplete.result.comment.completed_by, users.reviewB);

  project = await submitVideo(project, await commitVideo(project, 'f'));
  const replacementScope = await scopeFor(users.reviewA, project);
  assert.equal(replacementScope.scope.status, 'pending');
  const oldScope = await reviewRpc(users.reviewA, 'resolve', [project.id, active(project).submissions[0].id]);
  assert.equal(oldScope.scope.status, 'superseded');
  assert.equal(oldScope.roots[0].id, blockingId);
  assert.equal(oldScope.roots[0].completed_at !== null, true);
  await assert.rejects(reviewRpc(users.reviewA, 'mutate', [oldScope.scope.id, oldScope.scope.version, 'edit', {
    comment_id: blockingId, body: 'ห้ามแก้ scope ที่ superseded แล้ว',
  }, randomUUID()]), forbidden);
  const archivedPlannerView = await reviewRpc(users.planner, 'snapshot', [oldScope.scope.id, 0, 1, 0]);
  assert.equal(archivedPlannerView.capabilities.edit_fields, false);
  await assert.rejects(reviewRpc(users.planner, 'fields_update', [
    oldScope.scope.id, oldScope.scope.version, { campaign: 'late edit' }, randomUUID(),
  ]), forbidden);

  project = await command(users.reviewA, project.id, project.version, 'decide', votePayload(project, 0));
  project = await command(users.reviewB, project.id, project.version, 'decide', votePayload(project, 1));
  assert.equal(project.runtime.current_index, 1);
  assert.equal(project.runtime.stages[0].rounds.at(-1).status, 'approved');
});

test('private comment attachments reserve, attest and read only inside their authorized review scope', async () => {
  let project = await startVideoProject();
  project = await submitVideo(project, await commitVideo(project, '1'));
  const snapshot = await scopeFor(users.reviewA, project);
  const scopeId = snapshot.scope.id;
  const rootId = randomUUID();
  const root = await reviewRpc(users.reviewA, 'mutate', [scopeId, snapshot.scope.version, 'root', {
    id: rootId,
    body: 'แนบ reference ตรงนี้',
    frame_ms: 250,
    frame_index: 8,
    blocking: false,
  }, randomUUID()]);
  assert.equal(root.result.comment.id, rootId);

  const attachmentId = randomUUID();
  const digest = '9'.repeat(64);
  const args = [scopeId, rootId, attachmentId, 'reference.png', 'image/png', 128, digest];
  const reserved = await reviewRpc(users.reviewA, 'attachment_reserve', args);
  assert.equal(reserved.path, scopeId + '/' + attachmentId);
  assert.equal(reserved.state, 'reserved');
  assert.deepEqual(await reviewRpc(users.reviewA, 'attachment_reserve', args), reserved);
  await assert.rejects(reviewRpc(users.author, 'attachment_reserve', [scopeId, rootId, randomUUID(), 'other.png', 'image/png', 128, digest]), forbidden);
  await assert.rejects(reviewRpc(users.outsider, 'attachment_read', [attachmentId]), forbidden);

  const bucket = 'uat-review-attachments';
  await assert.rejects(as(users.author, tx => tx.query('insert into storage.objects values($1,$2)', [bucket, reserved.path])), forbidden);
  await as(users.reviewA, tx => tx.query('insert into storage.objects values($1,$2)', [bucket, reserved.path]));
  assert.equal((await as(users.reviewA, tx => tx.query(
    'select count(*)::integer as count from storage.objects where bucket_id=$1 and name=$2', [bucket, reserved.path],
  ))).rows[0].count, 1);
  await assert.rejects(reviewRpc(users.reviewA, 'attachment_complete', [attachmentId, digest, 128]), forbidden);
  const committed = await reviewRpc(users.reviewA, 'attachment_complete', [attachmentId, digest, 128], { 'x-review-media-key': setupKey });
  assert.equal(committed.state, 'committed');
  const withAttachment = await reviewRpc(users.reviewA, 'snapshot', [scopeId, 0, 50, 20]);
  assert.deepEqual(withAttachment.roots[0].attachments, [{
    id: attachmentId, filename: 'reference.png', mime_type: 'image/png', byte_size: 128,
    committed_at: committed.committed_at,
  }]);
  assert.equal((await reviewRpc(users.author, 'attachment_read', [attachmentId])).sha256_hex, digest);
  assert.equal((await as(users.author, tx => tx.query('select count(*)::integer as count from storage.objects where bucket_id=$1 and name=$2', [bucket, reserved.path]))).rows[0].count, 1);

  for (let index = 0; index < 4; index += 1) {
    await reviewRpc(users.reviewA, 'attachment_reserve', [scopeId, rootId, randomUUID(), `reference-${index}.png`, 'image/png', 1, String(index + 1).repeat(64)]);
  }
  await assert.rejects(reviewRpc(users.reviewA, 'attachment_reserve', [scopeId, rootId, randomUUID(), 'sixth.png', 'image/png', 1, '8'.repeat(64)]), invalid);

  const beforeDelete = await reviewRpc(users.reviewA, 'snapshot', [scopeId, 0, 50, 20]);
  await reviewRpc(users.reviewA, 'mutate', [scopeId, beforeDelete.scope.version, 'delete', { comment_id: rootId }, randomUUID()]);
  const attachmentRows = (await db.query('select state from uat_private.review_attachment where comment_id=$1 order by id', [rootId])).rows;
  assert.equal(attachmentRows.every(row => row.state === 'abandoned'), true);
  const afterDelete = await reviewRpc(users.reviewA, 'snapshot', [scopeId, 0, 50, 20]);
  assert.deepEqual(afterDelete.roots[0].attachments, []);
  await assert.rejects(reviewRpc(users.reviewA, 'attachment_read', [attachmentId]), forbidden);
  assert.equal((await as(users.reviewA, tx => tx.query(
    'select count(*)::integer as count from storage.objects where bucket_id=$1 and name=$2', [bucket, reserved.path],
  ))).rows[0].count, 0);
  await db.query("update uat_private.review_attachment set state='deleted' where comment_id=$1", [rootId]);
});

test('planner-owned Fields metadata is versioned, idempotent, actor-scoped, and emits realtime cursor state', async () => {
  let project = await startVideoProject();
  project = await submitVideo(project, await commitVideo(project, '3'));
  const snapshot = await scopeFor(users.planner, project);
  assert.equal(snapshot.capabilities.edit_fields, true);
  assert.equal(snapshot.decision, null);
  const key = randomUUID();
  const fields = { campaign: 'Holiday', channel: 'TikTok', owner: 'Creative Lead' };
  const updated = await reviewRpc(users.planner, 'fields_update', [snapshot.scope.id, snapshot.scope.version, fields, key]);
  assert.deepEqual(updated.result.fields, fields);
  assert.equal(updated.scope_version, snapshot.scope.version + 1);
  assert.equal(updated.event_cursor > snapshot.scope.event_cursor, true);
  assert.deepEqual(await reviewRpc(users.planner, 'fields_update', [snapshot.scope.id, snapshot.scope.version, fields, key]), updated);
  await assert.rejects(reviewRpc(users.author, 'fields_update', [snapshot.scope.id, updated.scope_version, { campaign: 'tamper' }, randomUUID()]), forbidden);
  const latest = await reviewRpc(users.planner, 'snapshot', [snapshot.scope.id, 0, 50, 20]);
  assert.deepEqual(latest.scope.fields, fields);
});

test('cleanup leases only old uncommitted attachments and records bounded retry state', async () => {
  let project = await startVideoProject();
  project = await submitVideo(project, await commitVideo(project, '2'));
  const snapshot = await scopeFor(users.reviewA, project);
  const scopeId = snapshot.scope.id;
  const rootId = randomUUID();
  const root = await reviewRpc(users.reviewA, 'mutate', [scopeId, snapshot.scope.version, 'root', {
    id: rootId, body: 'cleanup fixture', frame_ms: 0, frame_index: 0, blocking: false,
  }, randomUUID()]);
  assert.equal(root.result.comment.id, rootId);
  const oldId = randomUUID();
  const freshId = randomUUID();
  const old = await reviewRpc(users.reviewA, 'attachment_reserve', [scopeId, rootId, oldId, 'old.txt', 'text/plain', 1, '3'.repeat(64)]);
  await reviewRpc(users.reviewA, 'attachment_reserve', [scopeId, rootId, freshId, 'fresh.txt', 'text/plain', 1, '4'.repeat(64)]);
  await db.query("update uat_private.review_attachment set created_at=statement_timestamp()-interval '25 hours' where id=$1", [oldId]);

  const cleanup = (name, args = []) => db.transaction(async tx => {
    await tx.exec('set local role service_role');
    const placeholders = args.map((_, index) => '$' + (index + 1)).join(',');
    return (await tx.query(`select public.uat_review_cleanup_${name}(${placeholders}) as value`, args)).rows[0].value;
  });
  const selected = await cleanup('candidates', [100]);
  assert.deepEqual(selected, [{ id: oldId, path: old.path, state: 'abandoned', cleanup_attempts: 1 }]);
  assert.deepEqual(await cleanup('candidates', [100]), []);
  assert.deepEqual(await cleanup('mark', [oldId, false, 'storage_503']), { ok: true });
  const failed = (await db.query('select state,cleanup_attempts,cleanup_error from uat_private.review_attachment where id=$1', [oldId])).rows[0];
  assert.deepEqual(failed, { state: 'abandoned', cleanup_attempts: 1, cleanup_error: 'storage_503' });
  await db.query("update uat_private.review_attachment set cleanup_last_attempt_at=statement_timestamp()-interval '16 minutes' where id=$1", [oldId]);
  assert.equal((await cleanup('candidates', [100]))[0].cleanup_attempts, 2);
  assert.deepEqual(await cleanup('mark', [oldId, true, null]), { ok: true });
  assert.equal((await db.query('select state from uat_private.review_attachment where id=$1', [oldId])).rows[0].state, 'deleted');
  assert.equal((await db.query('select state from uat_private.review_attachment where id=$1', [freshId])).rows[0].state, 'reserved');
});
