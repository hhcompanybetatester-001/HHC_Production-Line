import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { createWorkflowFixture, users } from './helpers/project-workflow-fixture.mjs';

const migration = '20261129093000_uat_access_provisioning.sql';
const token = randomUUID();
const denied = { code: 'PT403', message: 'access_managed_by_hub' };
const forbidden = { code: 'PT403' };
const inherited = { code: 'PT422', message: 'entitlement_inherited' };
const subject = 'ฝ่ายผลิต:🎬';
let db, as;

async function value(connection, sql, parameters = []) {
  return (await connection.query(sql, parameters)).rows[0].value;
}

function provisioning(name, args = [], credential = token) {
  return db.transaction(async tx => {
    await tx.exec('set local role anon');
    const headers = credential ? { 'x-access-provisioning-token': credential } : {};
    await tx.query("select set_config('request.headers',$1,true)", [JSON.stringify(headers)]);
    const params = args.map((_, i) => '$' + (i + 1)).join(',');
    return value(tx, 'select public.uat_access_provisioning_' + name + '(' + params + ') as value', args);
  });
}

const read = id => provisioning('identity', [id]);
const change = (id, type, entitlement, version, key = randomUUID()) =>
  provisioning('command', [type, id, entitlement, version, key]);
const map = (id, user) => db.query(
  'insert into uat_private.access_provisioning_identity(external_subject,user_id) values($1,$2)', [id, user]);
const enable = connection => connection.query(
  "update uat_private.access_provisioning_config set managed=true, token_digest=encode(sha256(convert_to($1,'UTF8')),'hex') where id", [token]);
const native = (user, sql, args = []) => as(user, tx => value(tx, sql, args));
const createTask = user => native(user,
  "select public.uat_task_create('Synthetic rehearsal','',$1,now()+interval '1 day') as value", [users.backup]);

before(async () => {
  ({ db, as } = await createWorkflowFixture());
  await db.query("update public.uat_members set planner_tabs=array['w','l'], planner_role='none', can_assign_tasks=true where user_id=$1", [users.author]);
  await db.query("update public.uat_members set planner_role='none', planner_person_id='invalid person' where user_id=$1", [users.noWork]);
  await db.query("update public.uat_members set planner_role='admin', planner_person_id='legacy invalid person' where user_id=$1", [users.backup]);
  await db.query('update public.uat_members set active=false,deleted_at=now() where user_id=$1', [users.successor]);
  await map(subject, users.author);
  await map('invalid-person', users.noWork);
  await map('legacy-planner', users.backup);
  await map('session-test', users.reviewA);
  await map('co-admin', users.planner);
  await enable(db);
});
after(() => db?.close());

test('managed fresh schema exposes status only with a working source credential', async () => {
  assert.deepEqual(await provisioning('status'), { managed: true });
  await db.exec('update uat_private.access_provisioning_config set token_digest=null');
  try {
    await assert.rejects(provisioning('status'), { code: 'PT503' });
    await assert.rejects(native(users.admin,"select public.uat_account_creation_check('new-account') as value"), denied);
  } finally { await enable(db); }
});

test('each source RPC requires the backend credential, and mappings reject invalid or protected targets', async () => {
  for (const credential of ['', 'incorrect']) {
    await assert.rejects(provisioning('status', [], credential), forbidden);
    await assert.rejects(provisioning('identity', [subject], credential), forbidden);
    await assert.rejects(provisioning('command', ['assign_role', subject, 'co_admin', '1', randomUUID()], credential), forbidden);
  }
  for (const id of ['.', '..', 'a/b', ' x', 'x\u00a0', '\ufeffx', 'a\u0085b', '🎬'.repeat(161), '']) {
    await assert.rejects(read(id), { code: 'PT422' });
    await assert.rejects(map(id, users.reviewB), { code: '23514' });
    await assert.rejects(change(id, 'assign_role', 'access', '1'), { code: 'PT422' });
  }
  const longest = '🎬'.repeat(160);
  await map(longest, users.reviewB);
  assert.ok((await read(longest)).entitlements.includes('access'));
  await change(longest, 'revoke_role', 'access', '1');
  assert.deepEqual((await read(longest)).entitlements, []);
  await assert.rejects(read('absent'), { code: 'PT404' });
  await assert.rejects(map('duplicate', users.author), { code: '23505' });
  await assert.rejects(map('protected', users.admin), forbidden);
  await assert.rejects(map('deleted', users.successor), forbidden);
  await db.query('update auth.users set deleted_at=now() where id=$1', [users.reviewB]);
  assert.deepEqual((await read(longest)).entitlements, []);
  await assert.rejects(change(longest, 'assign_role', 'co_admin', '2'), forbidden);
  await assert.rejects(db.transaction(async tx => {
    await tx.exec('set local role authenticated');
    await tx.query('select * from uat_private.access_provisioning_receipt');
  }), { code: '42501' });
});

test('commands record changed and no-op receipts, exact retries and immutable audit snapshots', async () => {
  const before = ['access', 'assign_tasks', 'planner_tab_l', 'planner_tab_w'];
  assert.deepEqual(await read(subject), { outcome: 'applied', sourceVersion: '1', entitlements: before });
  const id = randomUUID();
  const applied = await change(subject, 'assign_role', 'planner_access', '1', id);
  assert.equal(applied.outcome, 'applied');
  assert.equal(applied.sourceVersion, '2');
  assert.equal(applied.changed, true);
  assert.equal(applied.disconnectUserId, users.author);
  await assert.rejects(change(subject, 'assign_role', 'planner_admin', '1'), { code: 'PT409', message: 'version_conflict' });
  await assert.rejects(change(subject, 'assign_role', 'planner_admin', '2', id), { code: 'PT409', message: 'idempotency_conflict' });
  const noop = await change(subject, 'assign_role', 'planner_access', '2');
  assert.equal(noop.outcome, 'already_applied');
  assert.equal(noop.sourceVersion, '2');
  assert.equal(noop.changed, false);
  assert.equal(noop.disconnectUserId, undefined);
  await change(subject, 'assign_role', 'planner_admin', '2');
  await assert.rejects(change(subject, 'revoke_role', 'planner_access', '3'), inherited);
  await change(subject, 'revoke_role', 'planner_admin', '3');
  const { entitlements } = await read(subject);
  assert.deepEqual(entitlements, ['access', 'planner_access', 'assign_tasks', 'planner_tab_l', 'planner_tab_w']);
  assert.deepEqual(await change(subject, 'assign_role', 'planner_access', '1', id), applied);
  const audits = (await db.query(
    'select before_entitlements,after_entitlements,outcome from uat_private.access_provisioning_audit where receipt_id=$1',
    [applied.receiptId])).rows;
  assert.deepEqual(audits, [{ before_entitlements: before, after_entitlements: entitlements, outcome: 'applied' }]);
  assert.equal(await value(db,'select count(*)::int as value from uat_private.access_provisioning_audit where external_subject=$1',[subject]), 4);
  assert.equal(await value(db,
    "select count(*)::int as value from uat_private.access_provisioning_receipt where key_digest=encode(sha256(convert_to($1,'UTF8')),'hex')", [id]), 1);
  for (const table of ['audit', 'receipt']) {
    const name = 'uat_private.access_provisioning_' + table;
    await assert.rejects(db.exec('delete from ' + name), forbidden);
    await assert.rejects(db.exec('update ' + name + ' set receipt_id=receipt_id'), forbidden);
  }
});

test('inherited assignment does not change hidden direct grants and team access needs a valid row scope', async () => {
  await assert.rejects(change('invalid-person', 'assign_role', 'planner_access', '1'),
    { code: 'PT422', message: 'planner_person_required' });
  await assert.rejects(change('legacy-planner', 'assign_role', 'planner_access', '1'),
    { code: 'PT422', message: 'planner_person_required' });
  const inheritedNoop = await change('co-admin', 'assign_role', 'assign_tasks', '1');
  assert.equal(inheritedNoop.outcome, 'already_applied');
  await assert.rejects(change('co-admin', 'revoke_role', 'assign_tasks', '1'), inherited);
  await change('co-admin', 'revoke_role', 'co_admin', '1');
  assert.ok(!(await read('co-admin')).entitlements.includes('assign_tasks'));
  await change('co-admin', 'assign_role', 'co_admin', '2');
  assert.ok((await read('co-admin')).entitlements.includes('assign_tasks'));
});

test('downgrading a historical Planner Admin immediately removes clip restoration from the same session', async () => {
  await db.exec(`insert into uat_private.deleted_clip(clip,position,daily) values('{"id":"synthetic-clip"}',0,'[]')`);
  const slice = () => native(users.backup,
    "select public.uat_planner_slice('l',date '2026-11-01',date '2026-11-15') as value");
  const before = await slice();
  assert.equal(before.can_restore, true);
  const result = await change('legacy-planner', 'revoke_role', 'planner_admin', '1');
  assert.equal(result.outcome, 'applied');
  assert.equal(result.sourceVersion, '2');
  const { entitlements } = await read('legacy-planner');
  assert.ok(entitlements.includes('planner_access'));
  assert.ok(!entitlements.includes('planner_admin'));
  const after = await slice();
  assert.equal(after.can_restore, false);
  await assert.rejects(native(users.backup, "select public.uat_planner_restore_scoped($1,'l') as value", [after.version]),
    { code: '42501', message: 'planner_forbidden' });
});

test('SQL independently rejects invalid commands and serializes competing versions', async () => {
  const id = 'concurrent-worker';
  await map(id, users.outsider);
  for (const args of [
    [null,id,'access','1',randomUUID()], ['assign_role',null,'access','1',randomUUID()],
    ['assign_role',id,'admin','1',randomUUID()], ['assign_role',id,'access','',randomUUID()],
    ['assign_role',id,'access','1','short'],
  ]) await assert.rejects(provisioning('command', args), { code: 'PT422' });
  const results = await Promise.allSettled([
    change(id,'revoke_role','co_admin','1'), change(id,'revoke_role','planner_tab_k','1')
  ]);
  assert.equal(results.filter(r => r.status === 'fulfilled' && r.value.sourceVersion === '2').length, 1);
  assert.equal(results.filter(r => r.status === 'rejected' && r.reason.message === 'version_conflict').length, 1);
  assert.equal((await read(id)).sourceVersion,'2');
});

test('authoritative scopes gate business actions while app access revoke preserves shared Auth sessions', async () => {
  await assert.rejects(createTask(users.reviewA), { code: '42501' });
  await change('session-test', 'assign_role', 'assign_tasks', '1');
  assert.match((await createTask(users.reviewA)).id, /^task:/);
  await change('session-test', 'revoke_role', 'assign_tasks', '2');
  await assert.rejects(createTask(users.reviewA), { code: '42501' });
  await change('session-test', 'revoke_role', 'planner_access', '3');
  await change('session-test', 'revoke_role', 'planner_tab_w', '4');
  await change('session-test', 'assign_role', 'planner_tab_w', '5');
  assert.deepEqual((await read('session-test')).entitlements, ['access','planner_tab_l','planner_tab_c','planner_tab_s',
    'planner_tab_d','planner_tab_w','planner_tab_e','planner_tab_ec','planner_tab_k','planner_tab_tm']);
  await db.query('insert into auth.sessions(id,user_id) values($1,$2)', [randomUUID(), users.reviewA]);
  const sessionCount = await value(db,'select count(*)::int as value from auth.sessions where user_id=$1',[users.reviewA]);
  await change('session-test', 'revoke_role', 'access', '6');
  assert.equal(await value(db,'select count(*)::int as value from auth.sessions where user_id=$1',[users.reviewA]), sessionCount);
  assert.deepEqual((await read('session-test')).entitlements, []);
  await assert.rejects(native(users.reviewA,'select public.uat_task_assignees() as value'),
    { code: '42501', message: 'no_membership' });
  await change('session-test', 'assign_role', 'access', '7');
  assert.equal((await native(users.reviewA,'select public.uat_profile() as value')).user_id, users.reviewA);
});

test('managed legacy single, bulk and create fail for humans including primary Admin while profile edits survive', async () => {
  for (const user of [users.admin, users.planner]) {
    await assert.rejects(native(user,'select public.uat_admin_update_user($1,$2) as value',
      [users.author, { can_assign_tasks: true }]), denied);
    await assert.rejects(native(user,"select public.uat_admin_bulk_planner_access(array[$1::uuid],'suspend') as value", [users.author]), denied);
    await assert.rejects(native(user,"select public.uat_account_creation_check('new-account') as value"), denied);
  }
  const profile = await native(users.admin,'select public.uat_admin_update_user($1,$2) as value',
    [users.author, { department: 'Synthetic QA' }]);
  assert.equal(profile.department, 'Synthetic QA');
  await assert.rejects(db.transaction(async tx => {
    await tx.exec('set local role service_role');
    await tx.query("select public.uat_account_register_activation($1,$2,'new-account','Synthetic','QA')", [users.admin, randomUUID()]);
  }), denied);
  await assert.rejects(db.query('update public.uat_members set active=false where user_id=$1', [users.author]), denied);
});

test('incremental migration over pre-existing accounts preserves their starting effective state', async () => {
  const fixture = await createWorkflowFixture({ includeMigration: file => file < migration });
  try {
    await fixture.db.query("update public.uat_members set planner_tabs=array['k'], can_assign_tasks=true where user_id=$1", [users.author]);
    await fixture.db.exec(await readFile(new URL('../supabase/migrations/' + migration, import.meta.url), 'utf8'));
    assert.equal(await value(fixture.db,'select managed as value from uat_private.access_provisioning_config where id'),false);
    await assert.rejects(value(fixture.db,'select public.uat_access_provisioning_status() as value'), { code: 'PT503' });
    await fixture.as(users.admin, async tx => {
      assert.equal(await value(tx, "select public.uat_account_creation_check('new-account') as value"), users.admin);
      assert.equal((await value(tx,'select public.uat_admin_update_user($1,$2) as value',
        [users.noWork, { can_assign_tasks: true }])).can_assign_tasks, true);
      assert.equal((await value(tx,
        "select public.uat_admin_bulk_planner_access(array[$1::uuid],'revoke_tabs',array['tm']) as value", [users.noWork])).updated_count, 1);
    });
    await fixture.db.query("insert into uat_private.access_provisioning_identity(external_subject,user_id) values('existing',$1)",[users.author]);
    await enable(fixture.db);
    await fixture.db.query("select set_config('request.headers',$1,false)",[JSON.stringify({ 'x-access-provisioning-token': token })]);
    assert.deepEqual(await value(fixture.db,"select public.uat_access_provisioning_identity('existing') as value"),
      { outcome: 'applied', entitlements: ['access','planner_access','assign_tasks','planner_tab_k'], sourceVersion: '1' });
  } finally { await fixture.db.close(); }
});
