import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const source = await readFile(new URL('../public/planner-connection.js', import.meta.url), 'utf8');
const clone = value => JSON.parse(JSON.stringify(value));
function fixture() {
  return { version: 1, export_tables: [], planner_tabs: ['w'], can_restore: false,
    directory: { people: [{ id: 'person', n: 'Editor' }], assignable_ids: ['person'], groups: [] },
    state: { t: [], o: [], w: [{ id: 'work', n: 'Before' }], pp: [], ch: [], st: [], cfg: {} } };
}
function harness() {
  const nodes = new Map();
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, { hidden: false, textContent: '', dataset: {}, style: {},
      classList: { contains: name => id === 'mod' && name === 'hid' },
      append() {}, addEventListener() {} });
    return nodes.get(id);
  };
  const tabs = ['w','e'].map(plannerTab => ({ dataset: { plannerTab } }));
  const ctx = { ready: true, view: 'w', ROLE: 'team', EDP: 'person', PF: [], SEL: [], ASG: false,
    SD: null, SDRAG: false, WS: null, EHD: null, RHD: null, MVD: null,
    S: null, renders: 0, requests: [], redirected: null,
    URLSearchParams, structuredClone, console, AbortController, setTimeout, clearTimeout,
    window: { addEventListener() {}, startAutoRefresh(options) { ctx.refreshOptions = options; return { stop() {}, request() {} }; } },
    document: { activeElement: null, hidden: false, querySelectorAll: () => tabs,
      createElement: () => ({ style: {}, addEventListener() {} }),
      querySelector: () => node('header'), addEventListener() {} },
    location: { replace: path => { ctx.redirected = path; } },
    $: node, norm() {}, rv() { ctx.renders++; },
    uatRequest: async path => { ctx.requests.push(path); return clone(ctx.result); },
  };
  ctx.result = fixture();
  const api = runInNewContext(source + `\n;({
    read: readPlannerWindow,
    refresh: typeof refreshPlannerAutomatically === 'function' ? refreshPlannerAutomatically : undefined,
    canRefresh: typeof canAutoRefreshPlanner === 'function' ? canAutoRefreshPlanner : undefined,
    start: startPlannerAutoRefresh,
    onError: typeof plannerAutoRefreshError === 'function' ? plannerAutoRefreshError : undefined,
    pending(value) { savePending = value; },
    save: savePlanner,
    remap: remapPlannerStatus,
    snapshot() { return {version:planVersion,range:loadedPlannerRange,state:S}; }
  })`, ctx);
  return { ctx, api, node };
}

test('planner receives another session update in its existing date window without manual reload', async () => {
  const { ctx, api } = harness();
  assert.equal(typeof api.refresh, 'function', 'automatic refresh is not implemented');
  await api.read('w', ['2026-11-01','2026-11-30']);
  ctx.result.version = 2;
  ctx.result.state.w[0].n = 'After';
  await api.refresh();
  assert.equal(api.snapshot().state.w[0].n, 'After');
  assert.equal(api.snapshot().version, 2);
  assert.equal(ctx.renders, 1);
  assert.equal(ctx.requests.at(-1), '/planner?tab=w&from=2026-11-01&to=2026-11-30');
  await api.refresh();
  assert.equal(ctx.renders, 1, 'unchanged data must not redraw user controls');
});

test('a queued calendar status change skips the daily rows of a just-finished campaign', async () => {
  const { ctx, api } = harness();
  ctx.ROLE = 'admin';
  ctx.result.state.t.push({ id: 'campaign', n: 'Campaign', st: 'Planning' });
  ctx.result.state.o.push({ tid: 'campaign', k: '2026-11-16', n: 1, st: 'Review' });
  ctx.result.state.st.push({ n: 'Review' });
  await api.read('c', ['2026-11-01','2026-11-30']);
  let allowFirstSave;
  const writes = [];
  ctx.uatRequest = (_path, _method, payload) => {
    writes.push(clone(payload));
    if (writes.length === 1) return new Promise(resolve => { allowFirstSave = resolve; });
    return Promise.resolve({ version: 3 });
  };
  ctx.S.t[0].done = 1;
  api.pending(true);
  const saved = api.save();
  ctx.S.st[0].n = 'Approved';
  api.remap('Review', 'Approved');
  api.pending(true);
  allowFirstSave({ version: 2 });
  await saved;
  assert.equal(writes[0].changes.t.upsert[0].done, 1);
  assert.deepEqual(writes[1].changes, { st: [{ n: 'Approved' }], status_changes: [{ from: 'Review', to: 'Approved' }] });
  assert.equal(ctx.S.t.length, 0);
  assert.equal(ctx.S.o.length, 0);
});

test('a campaign reopened from the completed tab leaves its local completed snapshot', async () => {
  const { ctx, api } = harness();
  ctx.ROLE = 'admin';
  ctx.result.state.t.push({ id: 'campaign', n: 'Campaign', done: 1 });
  await api.read('d', ['2026-11-01','2026-11-30']);
  ctx.S.t[0].done = 0;
  api.pending(true);
  ctx.uatRequest = async () => ({ version: 2 });
  await api.save();
  assert.equal(ctx.S.t.length, 0);
});

test('planner suspends background reads during drafts, dragging and saving', async () => {
  const { ctx, api, node } = harness();
  assert.equal(typeof api.canRefresh, 'function', 'safe background guard is missing');
  await api.read('w', ['2026-11-01','2026-11-30']);
  assert.equal(api.canRefresh(), true);
  for (const key of ['SD','WS','EHD','RHD','MVD']) {
    ctx[key] = true;
    assert.equal(api.canRefresh(), false, key);
    ctx[key] = null;
  }
  api.pending(true); assert.equal(api.canRefresh(), false); api.pending(false);
  ctx.document.activeElement = { matches: () => true };
  assert.equal(api.canRefresh(), false);
  ctx.document.activeElement = null;
  node('mod').classList.contains = () => false;
  assert.equal(api.canRefresh(), false);
  const calls = ctx.requests.length;
  await api.refresh();
  assert.equal(ctx.requests.length, calls, 'editing must not start an automatic read');
});

test('calendar refresh preserves saved selections, assignment mode and keyboard focus', async () => {
  const { ctx, api, node } = harness();
  await api.read('c', ['2026-11-01','2026-11-30']);
  const selected = ['2026-11-16'];
  ctx.SEL = selected;
  ctx.ASG = true;
  ctx.document.activeElement = { dataset: { plannerFocus: 'assign-toggle' }, matches: () => false };
  let focusOptions;
  const next = { dataset: { plannerFocus: 'assign-toggle' }, focus: options => { focusOptions = options; } };
  node('main').querySelectorAll = () => [next];
  assert.equal(api.canRefresh(), true);
  ctx.result.version++;
  assert.equal(await api.refresh(), true);
  assert.deepEqual(ctx.SEL, selected);
  assert.equal(ctx.ASG, true);
  assert.equal(focusOptions?.preventScroll, true);
});

test('a late background response cannot overwrite a newer view or a newly opened draft', async () => {
  const { ctx, api, node } = harness();
  assert.equal(typeof api.refresh, 'function', 'automatic refresh is not implemented');
  await api.read('w', ['2026-11-01','2026-11-30']);
  let resolve;
  ctx.uatRequest = () => new Promise(done => { resolve = done; });
  const pending = api.refresh();
  const stale = fixture(); stale.version = 2; stale.state.w[0].n = 'Stale';
  node('mod').classList.contains = () => false;
  resolve(stale); assert.equal(await pending, false, 'scheduler must keep the discarded notification pending');
  assert.equal(api.snapshot().state.w[0].n, 'Before');
  node('mod').classList.contains = () => true;
  const next = api.refresh();
  ctx.view = 'e'; resolve(stale); await next;
  assert.equal(api.snapshot().state.w[0].n, 'Before');
  assert.equal(ctx.renders, 0);
});

test('planner subscribes only to planner invalidations and acknowledges applied reads', async () => {
  const { ctx, api } = harness();
  await api.read('w', ['2026-11-01','2026-11-30']);
  api.start();
  assert.deepEqual(Array.from(ctx.refreshOptions.areas ?? []), ['planner']);
  assert.equal(await api.refresh(), true);
});

test('expired or forbidden access hides stale planner data while transient errors retain it', async () => {
  const { ctx, api, node } = harness();
  assert.equal(typeof api.onError, 'function', 'background error handling is missing');
  await api.read('w', ['2026-11-01','2026-11-30']);
  api.onError({status:502});
  assert.equal(node('workspace').hidden, false);
  assert.match(node('savest').textContent, /อัตโนมัติ/);
  api.onError({status:403,message:'Denied'});
  assert.equal(node('workspace').hidden, true);
  api.onError({status:401});
  assert.equal(ctx.redirected, '/');
});

test('background responses from before a manual read never replace its newer snapshot', async () => {
  const { ctx, api } = harness();
  await api.read('w', ['2026-11-01','2026-11-30']);
  let resolve;
  ctx.uatRequest = () => new Promise(done => { resolve = done; });
  const pending = api.refresh();
  const stale = fixture(); stale.state.w[0].n = 'Stale response';
  ctx.uatRequest = async () => {
    const latest = fixture(); latest.state.w[0].n = 'Latest read'; return latest;
  };
  await api.read('w', ['2026-11-01','2026-11-30']);
  resolve(stale); await pending;
  assert.equal(api.snapshot().state.w[0].n, 'Latest read');
  assert.equal(ctx.renders, 0);
});

test('permission failures for a tab left during the request do not interrupt the new tab', async () => {
  const { ctx, api } = harness();
  await api.read('w', ['2026-11-01','2026-11-30']);
  let reject;
  ctx.uatRequest = () => new Promise((_resolve, fail) => { reject = fail; });
  const pending = api.refresh();
  ctx.view = 'e';
  reject(Object.assign(new Error('Denied'), {status:403}));
  await pending;
  assert.equal(ctx.ready, true);
});

test('automatic updates add template and channel filter choices without resetting the chosen filter', async () => {
  for (const [mode, collection] of [['type','t'], ['ch','ch']]) {
    const { ctx, api, node } = harness();
    const selected = 'keep-selected';
    node('md').value = mode;
    const select = node('sub');
    select.value = selected;
    select.children = [];
    select.replaceChildren = (...children) => {
      select.children = children;
      select.value = children[0]?.value || '';
    };
    ctx.result.state[collection] = [{ id: selected, n: 'Before' }];
    await api.read('w', ['2026-11-01','2026-11-30']);
    ctx.result.version++;
    ctx.result.state[collection] = [{ id: 'new-option', n: '<New option>' }, { id: selected, n: 'Renamed' }];
    await api.refresh();
    assert.deepEqual(select.children.map(option => option.value), ['new-option', selected], mode);
    assert.equal(select.children[0].textContent, '<New option>');
    assert.equal(select.children[1].textContent, 'Renamed');
    assert.equal(select.value, selected);
    assert.equal(node('md').value, mode);
    ctx.result.version++;
    ctx.result.state[collection] = [{ id: 'new-option', n: 'New option' }];
    await api.refresh();
    assert.equal(select.value, selected, 'deleting selected filter must not silently broaden results');
    const removed = select.children.find(option => option.value === selected);
    assert.equal(removed.disabled, true);
  }
});

test('focused ordinary filters keep automatic refresh active while editable task fields pause it', async () => {
  const { ctx, api, node } = harness();
  await api.read('w', ['2026-11-01','2026-11-30']);
  for (const id of ['md','sub','fst','ftag','cb','q','wcat','wpp']) {
    ctx.document.activeElement = { id, matches: () => true };
    node(id).value = 'unchanged-filter';
    assert.equal(api.canRefresh(), true, id + ' must not suspend automatic refresh just by keeping focus');
    ctx.result.version++;
    ctx.result.state.w[0].n = 'Update with focus on ' + id;
    await api.refresh();
    assert.equal(api.snapshot().state.w[0].n, 'Update with focus on ' + id);
    assert.equal(node(id).value, 'unchanged-filter');
  }
  for (const id of ['team-note', 'wn', 'fn', 'eas', '']) {
    ctx.document.activeElement = { id, matches: () => true };
    assert.equal(api.canRefresh(), false, 'task field ' + id + ' must keep draft protection');
  }
});

