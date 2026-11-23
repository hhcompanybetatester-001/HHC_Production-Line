import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { readFile, readdir } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';

// Real migration functions and triggers, with synthetic identities in an in-memory DB.
// PGlite serializes SQL transactions: overlapping clients below share a stale snapshot,
// but this does not simulate separate PostgreSQL backends contending on a row lock.
const db = new PGlite({ extensions: { pgcrypto } });
const admin = '00000000-0000-4000-8000-000000000101';
const editorA = '00000000-0000-4000-8000-000000000102';
const editorB = '00000000-0000-4000-8000-000000000103';
const dates = ['2026-11-01', '2026-11-30'];
const emptyState = {
  ch: [], t: [], o: [], w: [], st: [], cfg: {},
  pp: [{ id: 'synthetic-a', n: 'Synthetic A' }, { id: 'synthetic-b', n: 'Synthetic B' }],
};
const workA = {
  id: 'synthetic-work-a', n: 'Synthetic Work A', a: ['synthetic-a'], src: 'team',
  s: '2026-11-18', e: '2026-11-19', h: 2, note: 'Synthetic fixture only',
};
const workB = {
  id: 'synthetic-work-b', n: 'Synthetic Work B', a: ['synthetic-b'], src: 'team',
  s: '2026-11-20', e: '2026-11-20', h: 1,
};

async function rpc(user, name, args) {
  return db.transaction(async tx => {
    await tx.exec('set local role authenticated');
    await tx.query("select set_config('request.jwt.claim.sub', $1, true)", [user]);
    const parameters = args.map((_, index) => '$' + (index + 1)).join(', ');
    return (await tx.query('select public.' + name + '(' + parameters + ') as value', args)).rows[0].value;
  });
}

const reload = (user, range = dates) => rpc(user, 'uat_planner_slice', ['w', ...range]);
const patch = (user, version, upsert = [], remove = []) => rpc(user, 'uat_planner_patch', [
  version, 'w', { w: { upsert, remove } },
]);
const stored = async () => (await db.query('select version, state, updated_by from public.uat_planner where id')).rows[0];

async function seed(work) {
  const initial = await reload(admin);
  return patch(admin, initial.version, work);
}

before(async () => {
  // Same Supabase auth/storage boundary as workflows.test.mjs; no network or real users.
  await db.exec(`
    create schema auth;
    create schema storage;
    create role anon;
    create role authenticated;
    create role service_role bypassrls;
    create table auth.users(id uuid primary key, email text, encrypted_password text, deleted_at timestamptz);
    create table auth.sessions(id uuid primary key, user_id uuid references auth.users on delete cascade);
    create function auth.jwt() returns jsonb language sql stable
      as 'select jsonb_build_object(''session_id'', nullif(current_setting(''request.jwt.claim.sub'', true), ''''))';
    create function auth.uid() returns uuid language sql stable
      as 'select nullif(current_setting(''request.jwt.claim.sub'', true), '''')::uuid';
    create table storage.buckets(id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
    create table storage.objects(bucket_id text, name text);
    alter table storage.objects enable row level security;
    grant usage on schema auth, storage to authenticated;
    grant select, insert on storage.objects to authenticated;
  `);
  const directory = new URL('../supabase/migrations/', import.meta.url);
  for (const file of (await readdir(directory)).filter(name => name.endsWith('.sql')).sort()) {
    await db.exec(await readFile(new URL(file, directory), 'utf8'));
  }
  for (const id of [admin, editorA, editorB]) {
    await db.query('insert into auth.users(id) values ($1)', [id]);
    await db.query('insert into auth.sessions(id, user_id) values ($1, $1)', [id]);
  }
  await db.query(`
    insert into public.uat_members(user_id, full_name, department, planner_role, planner_person_id)
    values ($1, 'Synthetic admin', 'QA', 'admin', null),
           ($2, 'Synthetic A', 'QA', 'team', 'synthetic-a'),
           ($3, 'Synthetic B', 'QA', 'team', 'synthetic-b')
  `, [admin, editorA, editorB]);
});

beforeEach(async () => {
  await db.exec('truncate public.uat_planner_changes, uat_private.planner_assignments, uat_private.deleted_clip');
  await db.query('update public.uat_planner set state = $1, version = 0, updated_by = null where id', [emptyState]);
});

after(() => db.close());

test('admin-created Work is stored and returned by an immediate fresh authenticated reload', async () => {
  const initial = await reload(admin);
  const saved = await patch(admin, initial.version, [workA]);
  assert.equal(saved.version, initial.version + 1);
  const fresh = await reload(editorA);
  assert.equal(fresh.version, saved.version);
  assert.deepEqual(fresh.state.w, [workA]);
  assert.deepEqual((await stored()).state.w, [workA]);
});

test('team-created Work survives an authenticated reload after the SQL clock advances two hours', async t => {
  const createdAt = Date.parse('2026-11-18T14:00:00+07:00');
  t.mock.timers.enable({ apis: ['Date'], now: createdAt });
  const initial = await reload(editorA);
  const saved = await patch(editorA, initial.version, [workA]);
  assert.deepEqual((await reload(editorA)).state.w, [workA]);
  assert.equal((await db.query('select now() as clock')).rows[0].clock.getTime(), createdAt);

  t.mock.timers.tick(2 * 60 * 60 * 1000);
  // Assert the database clock really moved, rather than only changing a JS variable.
  assert.equal((await db.query('select now() as clock')).rows[0].clock.getTime(), createdAt + 7_200_000);
  const later = await reload(editorA);
  assert.equal(later.version, saved.version);
  assert.deepEqual(later.state.w, [workA]);
  const row = await stored();
  assert.deepEqual(row.state.w, [workA]);
  assert.equal(row.updated_by, editorA);
  assert.equal((await db.query('select count(*)::int as count from public.uat_planner_changes')).rows[0].count, 1);
});

test('different users editing different Work from the same version conflict and retain both edits after reload and retry', async () => {
  await seed([workA, workB]);
  const [viewA, viewB] = await Promise.all([reload(editorA), reload(editorB)]);
  assert.equal(viewA.version, viewB.version);
  const changedA = { ...workA, n: 'Synthetic A edited', h: 3 };
  const changedB = { ...workB, n: 'Synthetic B edited', h: 4 };
  const results = await Promise.allSettled([
    patch(editorA, viewA.version, [changedA]),
    patch(editorB, viewB.version, [changedB]),
  ]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const loserIndex = results.findIndex(result => result.status === 'rejected');
  assert.equal(results[loserIndex].reason.code, 'PT409');
  assert.equal(results[loserIndex].reason.message, 'planner_conflict');
  const afterConflict = await stored();
  assert.equal(afterConflict.version, viewA.version + 1);
  assert.deepEqual(afterConflict.state.w, loserIndex === 0 ? [workA, changedB] : [changedA, workB]);

  const losingUser = [editorA, editorB][loserIndex];
  const fresh = await reload(losingUser);
  const retry = await patch(losingUser, fresh.version, [[changedA, changedB][loserIndex]]);
  const final = await reload(admin);
  assert.equal(final.version, viewA.version + 2);
  assert.equal(final.version, retry.version);
  assert.deepEqual(final.state.w, [changedA, changedB]);
  assert.deepEqual((await stored()).state.w, [changedA, changedB]);
});

test('a stale edit of the same Work is rejected without overwriting the acknowledged edit', async () => {
  await seed([workA]);
  const [adminView, teamView] = await Promise.all([reload(admin), reload(editorA)]);
  const accepted = { ...workA, n: 'Synthetic accepted edit', h: 5 };
  const stale = { ...workA, n: 'Synthetic stale edit', h: 8 };
  const saved = await patch(admin, adminView.version, [accepted]);
  await assert.rejects(patch(editorA, teamView.version, [stale]), { code: 'PT409', message: 'planner_conflict' });
  const fresh = await reload(editorA);
  assert.equal(fresh.version, saved.version);
  assert.deepEqual(fresh.state.w, [accepted]);
  assert.deepEqual((await stored()).state.w, [accepted]);
});

test('an explicit Work removal deletes only the requested ID and survives reload', async () => {
  const similarlyNamed = { ...workA, id: 'synthetic-work-a-2' };
  const initial = await seed([workA, similarlyNamed, workB]);
  const saved = await patch(admin, initial.version, [], [workA.id]);
  const fresh = await reload(admin);
  assert.equal(fresh.version, saved.version);
  assert.deepEqual(fresh.state.w, [similarlyNamed, workB]);
  assert.deepEqual((await stored()).state.w, [similarlyNamed, workB]);
});

test('a Work omitted from the selected date slice remains stored when an in-range Work is edited', async () => {
  const distant = { ...workB, s: '2027-04-01', e: '2027-04-02' };
  await seed([workA, distant]);
  const visible = await reload(editorA);
  assert.deepEqual(visible.state.w, [workA]);
  const edited = { ...workA, note: 'Synthetic edit in November', h: 2.5 };
  const saved = await patch(editorA, visible.version, [edited]);
  assert.deepEqual((await reload(editorA)).state.w, [edited]);
  const april = await reload(editorB, ['2027-04-01', '2027-04-30']);
  assert.equal(april.version, saved.version);
  assert.deepEqual(april.state.w, [distant]);
  assert.deepEqual((await stored()).state.w, [edited, distant]);
});
