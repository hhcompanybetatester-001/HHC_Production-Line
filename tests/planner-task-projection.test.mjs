import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const db = new PGlite();
const admin = '00000000-0000-4000-a000-000000000001';
const deadline = '2028-07-17 16:59:59+00';
const edited = { id: 'edited', n: 'แก้คลิป', note: 'คำอธิบาย', chs: ['yt'], ded: ['person-a'] };
const fixture = {
  ch: [{ id: 'yt', on: true }, { id: 'ig', on: false }],
  t: [
    { ...edited, dt: ['2028-07-15', '2028-07-16', '2028-07-17', '2028-07-18'] },
    { id: 'finite', n: 'คลิปประจำ', chs: ['yt'], ded: ['person-a'], f: 'w', d: [1],
      from: '2035-07-01', to: '2035-07-15' },
    { id: 'monthly', n: 'คลิปรายเดือน', chs: ['yt'], ded: ['person-a'], f: 'm', md: [1, 15],
      from: '2035-08-01', to: '2035-08-15' },
    { id: 'archived', n: 'จบแคมเปญ', chs: ['yt'], ded: ['person-a'], dt: ['2028-07-17'], done: 1 },
    { id: 'disabled', n: 'ปิดช่อง', chs: ['ig'], ded: ['person-a'], dt: ['2028-07-17'] }
  ],
  o: [
    { tid: 'edited', k: '2028-07-15', n: 1, skip: 1 },
    { tid: 'edited', k: '2028-07-15', n: 2, ed: ['person-a'] },
    { tid: 'edited', k: '2028-07-16', n: 1, ed: ['person-b'] },
    { tid: 'edited', k: '2028-07-16', n: 2, edx: 1, ed: [] },
    { tid: 'edited', k: '2028-07-17', n: 1, ed: ['person-a'], st: 'เสร็จ', et: '2028-07-14', ete: '2028-07-16' },
    { tid: 'edited', k: '2028-07-17', n: 2, ch: ['ig'] },
    { tid: 'edited', k: '2028-07-18', n: 1, et: '2028-07-17' }
  ],
  w: [
    { id: 'prior', n: 'งานถ่าย', note: 'ที่สตูดิโอ', a: ['person-a'], s: '2028-07-16', e: '2028-07-17', done: 1 },
    { id: 'other', n: 'งานของคนอื่น', a: ['person-b'], s: '2028-07-17' }
  ],
  pp: [],
  st: [{ n: 'เสร็จ', d: 1 }],
  cfg: {}
};

before(async () => {
  await db.exec(`
    create schema auth;
    create role anon;
    create role authenticated;
    create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql stable
      as 'select nullif(current_setting(''request.jwt.claim.sub'', true), '''')::uuid';
  `);
  for (const localFile of [
    'clip-planner-uat.sql',
    'migrations/20261115103118_uat_planner_clip_recovery.sql',
    'migrations/20261115110141_uat_my_task_planner_projection.sql'
  ]) {
    const sql = await readFile(new URL('../supabase/' + localFile, import.meta.url), 'utf8');
    await db.exec(sql);
  }
  await db.query('insert into auth.users values ($1)', [admin]);
  await db.query(`
    insert into public.uat_members(user_id, full_name, department, planner_role)
    values ($1, 'ทดสอบ', 'Production', 'admin')
  `, [admin]);
  await db.query('update public.uat_planner set state = $1::jsonb where id', [fixture]);
});

after(() => db.close());

async function tasks(person) {
  return (await db.query(`
    select id, source, title, description, assigned_by_id, assigned_at, due_at::text as due_at, done
    from uat_private.planner_tasks($1) order by id
  `, [person])).rows;
}

async function save(state, version, restore = false) {
  await db.transaction(async tx => {
    await tx.exec('set local role authenticated');
    await tx.query("select set_config('request.jwt.claim.sub', $1, true)", [admin]);
    if (restore) await tx.query('select public.uat_planner_restore_clip($1)', [version]);
    else await tx.query('select public.uat_planner_save_with_recovery($1, $2)', [version, state]);
  });
}

test('projection matches recurrence, per-occurrence edits, skip and channel rules', async () => {
  const mine = await tasks('person-a');
  assert.deepEqual(mine.map(task => task.id), [
    'clip:edited:2028-07-17:1', 'clip:edited:2028-07-18:1',
    'clip:finite:2035-07-02:1', 'clip:finite:2035-07-09:1',
    'clip:monthly:2035-08-01:1', 'clip:monthly:2035-08-15:1',
    'work:prior'
  ]);
  assert.equal(mine[0].done, true);
  assert.equal(mine[0].due_at, '2028-07-16 16:59:59+00');
  assert.equal(mine[1].due_at, deadline);
  assert.equal(mine.at(-1).due_at, deadline);
  assert.equal(mine.at(-1).done, true);
  assert.equal(mine.at(-1).description, 'ที่สตูดิโอ');
  assert.ok(mine.every(task => task.assigned_at === null && task.assigned_by_id === null));
  assert.deepEqual((await tasks('person-b')).map(task => task.id), [
    'clip:edited:2028-07-16:1', 'work:other'
  ]);
  assert.deepEqual(await tasks(null), []);
});

test('assignment provenance comes from the save actor and survives edits and clip restore', async () => {
  const updated = {
    ...fixture,
    t: fixture.t.map(t => t.id === edited.id ? { ...t, ded: [...t.ded, 'person-b'] } : t),
    w: [...fixture.w, { id: 'new', n: 'งานใหม่', a: ['person-a'], s: '2028-07-17' }]
  };
  await save(updated, 0);
  const newerWork = (await tasks('person-a')).find(task => task.id === 'work:new');
  const inherited = (await tasks('person-b')).find(task => task.id === 'clip:edited:2028-07-18:1');
  assert.equal(newerWork.assigned_by_id, admin);
  assert.equal(inherited.assigned_by_id, admin);
  assert.ok(inherited.assigned_at);
  assert.equal((await tasks('person-a')).find(task => task.id === 'work:prior').assigned_at, null);
  const withoutClip = {
    ...updated,
    t: updated.t.filter(t => t.id !== edited.id),
    o: updated.o.filter(o => o.tid !== edited.id)
  };
  await save(withoutClip, 1);
  assert.ok(!(await tasks('person-b')).some(task => task.id.startsWith('clip:edited:')));
  await save(undefined, 2, true);
  assert.deepEqual((await tasks('person-b')).find(task => task.id === inherited.id), inherited);
  assert.equal((await tasks('person-a')).find(task => task.id === 'clip:edited:2028-07-18:1').assigned_at, null);
  assert.deepEqual((await tasks('person-a')).find(task => task.id === 'work:new'), newerWork);
});

