import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

test('planner changes include only edited, added and removed records from the loaded view', async () => {
  const source = await readFile(new URL('../public/planner-connection.js', import.meta.url), 'utf8');
  const { plannerChanges } = runInNewContext(source + '\n;({ plannerChanges })', {
    window: { addEventListener() {} },
  });
  const original = {
    w: [{ id: 'keep', h: 1 }, { id: 'edit', h: 2 }], ch: [], pp: [], t: [], st: [], cfg: {},
    o: [{ tid: 'clip', k: '2026-11-16', n: 2 }, { tid: 'clip', k: '2026-11-16', n: 1 }],
  };
  const edited = {
    ...original,
    w: [{ id: 'keep', h: 1 }, { id: 'edit', h: 3 }, { id: 'new', h: 1 }],
    o: original.o.slice(1),
  };
  assert.deepEqual(JSON.parse(JSON.stringify(plannerChanges(original, edited))), {
    o: { upsert: [], remove: ['clip|2026-11-16|2'] },
    w: { upsert: [{ id: 'edit', h: 3 }, { id: 'new', h: 1 }], remove: [] },
  });
});

test('copying a finished campaign opens a new active clip draft in an allowed tab', async () => {
  const source = await readFile(new URL('../public/planner.html', import.meta.url), 'utf8');
  const copy = source.slice(source.indexOf('function activeClipCreationTab('), source.indexOf('function dupOnDay('));
  const campaign = { id: 'done', n: 'Campaign', chs: ['channel'], d: [], md: [], dt: ['2026-11-16'], done: 1 };
  const events = [];
  const context = {
    view: 'd', allowedPlannerTabs: new Set(['d', 'c']), S: { t: [campaign] }, structuredClone,
    setView: async tab => { events.push(tab); context.S.t = []; return true; },
    openT: (id, draft) => events.push({ id, draft }),
  };
  await runInNewContext(copy + '\n;dupT("done")', context);
  assert.equal(events[0], 'c');
  assert.equal(events[1].id, null);
  assert.equal(events[1].draft.done, 0);
  assert.equal(events[1].draft.n, 'Campaign (สำเนา)');
  assert.deepEqual(Array.from(events[1].draft.dt), campaign.dt);
  assert.equal(campaign.done, 1);
});

test('KPI Today resets the date through the async planner-window loader', async () => {
  const source = await readFile(new URL('../public/planner.html', import.meta.url), 'utf8');
  const today = source.match(/^function kToday\(\).+$/m)?.[0];
  assert.match(source, /onclick="kToday\(\)">วันนี้<\/button>/);
  const context = {
    KD: '2026-10-15',
    changePlannerDates: async update => { update(); return context.KD; },
  };
  assert.equal(await runInNewContext(today + '\n;kToday()', context), '');
});

test('work-planner team directory stays available without out-of-scope name or color writes', async () => {
  const source = await readFile(new URL('../public/planner.html', import.meta.url), 'utf8');
  const directory = source.slice(source.indexOf('function canEditPlannerPeople('), source.indexOf('function themePref('));
  const person = { id: 'test-editor', n: 'Editor', c: '#123456' };
  let markup;
  let saves = 0;
  const context = {
    ROLE: 'admin', view: 'w', canManageAccounts: true, S: { w: [], pp: [person] },
    assignablePeople: () => [person], esc: value => value, ini: name => name[0],
    mod: html => { markup = html; }, sv() { saves++; }, rv() {},
  };
  const ui = runInNewContext(directory + '\n;({openPp, ppSet})', context);
  ui.openPp();
  assert.match(markup, /Editor/);
  assert.match(markup, /\/admin\.html/);
  assert.doesNotMatch(markup, /<input/);
  ui.ppSet(person.id, 'n', 'Edited');
  assert.equal(saves, 0);
  context.view = 'c';
  ui.openPp();
  assert.match(markup, /<input/);
  ui.ppSet(person.id, 'n', 'Edited');
  assert.equal(saves, 1);
  assert.equal(context.S.pp[0].n, 'Edited');
});

test('team calendar keeps authorized clip status actions and omits assignment controls', async () => {
  const source = await readFile(new URL('../public/planner.html', import.meta.url), 'utf8');
  const functions = [
    source.match(/^function asgBtn\(\).+$/m)[0],
    source.slice(source.indexOf('function edBar('), source.indexOf('function rEdit(')),
    source.slice(source.indexOf('function todayClipActions('), source.indexOf('async function openToday(')),
  ].join('\n');
  const ctx = {
    ROLE: 'team', PERSON: 'staff', ASG: false, S: { st: [{ n: 'Done', d: 1 }] },
    isAdm: status => status === 'Locked', canSt: () => true, isDone: () => false,
    stDis: () => '', stOptions: () => '<option>In review</option>', sp: status => status,
  };
  const { asgBtn, edBar, todayClipActions } = runInNewContext(functions + '\n;({asgBtn, edBar, todayClipActions})', ctx);
  assert.equal(asgBtn(), '');
  assert.equal(edBar({}), '');
  const clip = { t: { id: 'clip' }, n: 1, ed: ['other'], st: 'In review' };
  const date = '2026-11-16';
  assert.doesNotMatch(todayClipActions(clip, date), /onchange|onclick/);
  assert.match(todayClipActions({ ...clip, ed: ['staff'] }, date), /setSt/);
  assert.doesNotMatch(todayClipActions({ ...clip, ed: ['staff'], st: 'Locked' }, date), /onchange|onclick/);
  ctx.ROLE = 'admin';
  assert.match(asgBtn(), /assign-toggle/);
  assert.match(todayClipActions(clip, date), /markDone/);
});

