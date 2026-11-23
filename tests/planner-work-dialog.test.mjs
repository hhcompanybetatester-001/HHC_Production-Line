import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

test('the planner work editor assigns stored dates and hours as input values', async () => {
  const source = await readFile(new URL('../public/planner.html', import.meta.url), 'utf8');
  const dialog = source.slice(source.indexOf('function openW('), source.indexOf('function wgcR('));
  const record = {
    id: 'work-editor-test', n: 'Review artwork', s: '2026-11-16', e: '2026-11-18',
    h: 2.5, c: '#7c3aed', a: [],
  };
  const inputs = Object.fromEntries(['wst', 'wen', 'wh'].map(id => [id, { value: '' }]));
  let markup;
  runInNewContext(dialog + '\nopenW(S.w[0].id)', {
    S: { w: [record] }, mod: html => { markup = html; }, esc: value => value ?? '',
    ROLE: 'admin', canEditPlannerWork: () => true, wgcR() {}, wpplR() {}, $: id => inputs[id],
  });
  assert.doesNotMatch(markup, /2026-11-16|2026-11-18|2\.5/);
  assert.deepEqual(Object.values(inputs).map(input => String(input.value)), [record.s, record.e, String(record.h)]);
});

test('planner load keeps a one-day work item when the end date is absent', async () => {
  const source = await readFile(new URL('../public/planner.html', import.meta.url), 'utf8');
  const norm = source.slice(source.indexOf('function norm()'), source.indexOf('const jp='));
  const S = { t: [], o: [], w: [{ s: '2026-11-16' }, { s: '2026-11-16', e: '' }, { s: '2026-11-16', e: '2026-11-18' }] };
  runInNewContext(norm + '\n norm()', { S, syncST() {} });
  assert.deepEqual(S.w.map(item => item.e), ['2026-11-16', '2026-11-16', '2026-11-18']);
});

test('team work editor creates only self-owned work and opens other planner work read-only', async () => {
  const source = await readFile(new URL('../public/planner.html', import.meta.url), 'utf8');
  const guardStart = source.indexOf('function canEditPlannerWork(');
  const guards = guardStart < 0 ? '' : source.slice(guardStart, source.indexOf('function rWork(', guardStart));
  const dialog = source.slice(source.indexOf('function openW('), source.indexOf('const dayAt='));
  const record = {
    id: 'assigned', n: 'Assigned by Admin', s: '2026-11-16', e: '2026-11-17',
    g: '', h: 2, c: '#7c3aed', a: ['staff'], note: 'Assigned details',
  };
  const inputs = Object.fromEntries(['wn', 'wg', 'wc', 'wst', 'wen', 'wnote', 'wdone', 'wh', 'wgc', 'wppl', 'work-save', 'work-save-feedback']
    .map(id => [id, { value: '', dataset: {}, isConnected: true, closest: () => ({ inert: false }) }]));
  const S = { w: [record] };
  let markup;
  let saves = 0;
  const ctx = {
    ROLE: 'team', PERSON: 'staff', S, ready: true, plannerLoading: false, planError: null,
    loadedPlannerRange: ['2026-11-01','2026-12-12'], mod: html => { markup = html; },
    esc: value => value ?? '', ppOf: () => [{ n: 'Staff' }], plannerPerson: () => ({ n: 'Staff' }),
    thD: date => date, wCol: () => '#7c3aed', allWCats: () => [], $: id => inputs[id],
    pnames: () => '', avs: () => '',
    async sv() { saves++; return true; }, closeM() {}, rv() {}, uid: () => 'owned', personOptions: () => '<input class="wa">',
    document: { querySelectorAll: () => [{ value: 'other' }] }, confirm: () => true,
  };
  const api = runInNewContext(guards + dialog + '\n;({openW, saveW, delW, dupW, renderWorkBar})', ctx);
  api.openW(record.id);
  assert.match(markup, /Assigned details/);
  assert.doesNotMatch(markup, /<input|saveW|delW|dupW/);
  for (const foreignWork of [record, { ...record, src: 'team', a: ['staff', 'other'] }]) {
    const bar = api.renderWorkBar({ x: foreignWork, ca: 0, cb: 1, l: 0, sh: true, eh: true });
    assert.match(bar, /read-only/);
    assert.doesNotMatch(bar, /class="wh /);
  }
  api.delW(record.id);
  assert.equal(S.w.length, 1);
  api.openW(null, record.s, record.e);
  assert.doesNotMatch(markup, /id="wppl"/);
  inputs.wn.value = 'Self-owned task';
  await api.saveW('');
  const own = S.w.find(item => item.id === 'owned');
  assert.equal(own.src, 'team');
  assert.deepEqual(Array.from(own.a), ['staff']);
  assert.equal(saves, 1);
  assert.match(api.renderWorkBar({ x: own, ca: 0, cb: 1, l: 0, sh: true, eh: true }), /class="wh l"/);
  api.openW(own.id);
  assert.match(markup, /saveW/);
  api.dupW(own.id);
  assert.match(inputs.wn.value, /สำเนา/);
  assert.doesNotMatch(markup, /id="wppl"/);
});

