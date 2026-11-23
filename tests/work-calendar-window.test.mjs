import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const [html, connection] = await Promise.all([
  readFile(new URL('../public/planner.html', import.meta.url), 'utf8'),
  readFile(new URL('../public/planner-connection.js', import.meta.url), 'utf8'),
]);
const dates = html.slice(html.indexOf('const esc='), html.indexOf('const chOf='));
const normalize = html.slice(html.indexOf('function norm('), html.indexOf('const jp='));
const workView = html.slice(html.indexOf('const WDEF='), html.indexOf('function openW('));
const peopleView = html.slice(html.indexOf('const avs='), html.indexOf('function qaAdd('));

function harness(cursor, works = []) {
  const nodes = new Map();
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, {
      id, value: '', innerHTML: '', dataset: {}, hidden: false,
      classList: { contains: name => id === 'mod' && name === 'hid' },
    });
    return nodes.get(id);
  };
  const calls = [];
  const [year, month, day] = cursor.split('-').map(Number);
  const monthCursor = new Date(year, month - 1, day);
  monthCursor.setDate(1); // The deployed initialization, mv() and today() preserve this invariant.
  const ctx = {
    mo: monthCursor, S: null, view: 'w', ROLE: 'admin', PERSON: '',
    ready: true, EDP: '', PF: [], SD: null, SDRAG: false, WS: null, EHD: null, RHD: null, MVD: null,
    structuredClone, URLSearchParams, $: node, TH: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
    document: { hidden: false, activeElement: null, querySelectorAll: () => [{ dataset: { plannerTab: 'w' } }] },
    window: { addEventListener() {} }, syncST() {}, ppOf: () => [], tagCol: () => '#7c3aed',
    async uatRequest(path) { calls.push(path); return structuredClone(ctx.response); },
    response: {
      version: 1, export_tables: ['w'], planner_tabs: ['w'], can_restore: false,
      directory: { people: [], assignable_ids: [], groups: [] },
      state: { t: [], o: [], w: works, pp: [], ch: [], st: [], cfg: {} },
    },
  };
  const api = runInNewContext(dates + normalize + connection + workView + peopleView +
    '\n;({render:rWork,range:selectedPlannerRange,read:readPlannerWindow,refresh:refreshPlannerAutomatically})', ctx);
  ctx.rv = () => api.render();
  return { ctx, api, calls, markup: () => node('main').innerHTML };
}

const dayKeys = markup => [...markup.matchAll(/class="wd [^"]*" data-k="([^"]+)"/g)].map(match => match[1]);
const workIds = markup => [...new Set([...markup.matchAll(/class="wb [^"]*" data-id="([^"]+)"/g)].map(match => match[1]))];

// Literal bounds are hand-derived from a Sunday-first, six-week month grid.
for (const [cursor, first, last] of [
  ['2026-11-18', '2026-11-01', '2026-12-12'],
  ['2026-11-01', '2026-11-01', '2026-12-12'],
  ['2026-11-02', '2026-11-01', '2026-12-12'],
  ['2026-11-03', '2026-11-01', '2026-12-12'],
  ['2026-11-05', '2026-11-01', '2026-12-12'],
  ['2026-11-06', '2026-11-01', '2026-12-12'],
  ['2026-11-07', '2026-11-01', '2026-12-12'],
  ['2026-05-31', '2026-04-26', '2026-06-06'],
  ['2026-08-31', '2026-07-26', '2026-09-05'],
  ['2026-12-31', '2026-11-29', '2027-01-09'],
  ['2027-01-15', '2026-12-27', '2027-02-06'],
  ['2028-02-29', '2028-01-30', '2028-03-11'],
]) {
  test(`Work calendar cells match the API month window for cursor ${cursor}`, async () => {
    const h = harness(cursor);
    assert.deepEqual(Array.from(h.api.range('w')), [first, last]);
    await h.api.read('w');
    h.api.render();
    const keys = dayKeys(h.markup());
    assert.equal(keys.length, 42);
    assert.equal(new Set(keys).size, 42);
    assert.deepEqual([keys[0], keys.at(-1)], [first, last]);
    assert.ok(keys.every(key => key >= first && key <= last));
  });
}

test('in-range Work including the final grid day remains rendered after a scoped automatic refresh', async () => {
  const works = [
    { id: 'november-work', n: 'November work', s: '2026-11-18', e: '2026-11-18', a: [], h: 1, note: '', done: 0 },
    { id: 'final-grid-day', n: 'Final grid day', s: '2026-12-12', e: '2026-12-12', a: [], h: 2, note: '', done: 0 },
  ];
  const h = harness('2026-11-18', works);
  await h.api.read('w');
  h.api.render();
  assert.deepEqual(workIds(h.markup()), ['november-work', 'final-grid-day']);

  h.ctx.response.version = 2;
  h.ctx.response.state.w[0].note = 'Updated by another session';
  assert.equal(await h.api.refresh(), true);
  assert.deepEqual(workIds(h.markup()), ['november-work', 'final-grid-day']);
  assert.deepEqual(h.calls, [
    '/planner?tab=w&from=2026-11-01&to=2026-12-12',
    '/planner?tab=w&from=2026-11-01&to=2026-12-12',
  ]);
});
