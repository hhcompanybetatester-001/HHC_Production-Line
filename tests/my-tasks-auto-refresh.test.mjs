import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';

const source = await readFile(new URL('../public/my-tasks.js', import.meta.url), 'utf8');
const activeData = title => ({ today: '2030-06-15', tasks: [{ id: 'task:one', title, source: 'general', due_at: '2030-06-15T17:00:00+07:00', done: false }] });
const completedData = (page = 1) => ({ page, page_size: 50, total: 51, tasks: [{ id: 'task:done', title: 'Completed task', source: 'general', completed_at: '2030-06-14T12:00:00Z', done: true }] });

function harness() {
  class Node {
    constructor(tag = 'div') { this.tag = tag; this.children = []; this.dataset = {}; this.hidden = false; this.textContent = ''; this.replacements = 0; this.classList = { add() {}, toggle() {} }; }
    append(...items) { this.children.push(...items); }
    replaceChildren(...items) { this.children = items; this.replacements++; }
    setAttribute() {}
    addEventListener() {}
    querySelector() { return null; }
    querySelectorAll() { return []; }
    contains() { return false; }
  }
  const nodes = new Map();
  const get = id => { if (!nodes.has(id)) nodes.set(id, new Node()); return nodes.get(id); };
  get('task-form').hidden = get('personal-task-form').hidden = true;
  const doc = { getElementById: get, createElement: tag => new Node(tag), createDocumentFragment: () => new Node('fragment'), activeElement: null, querySelector: () => null, querySelectorAll: () => [] };
  let handler = async path => path.startsWith('/tasks/completed') ? completedData() : activeData('First task');
  const calls = [];
  const win = { addEventListener() {}, startAutoRefresh(options) { win.refreshOptions = options; return {stop(){},request(){}}; } };
  const exported = source.replace(/\}\)\(\);\s*$/, `return { refreshActiveTasks, refreshCompletedTasks, refreshTasksAutomatically, canRefreshTasks, invalidate: () => { taskRefreshGeneration++; }, setPage: page => { finishedPage = page; } }; })();`);
  const methods = runInNewContext(exported.replace('return { refreshActiveTasks', 'return { resolveTaskLink: typeof resolveTaskLink === "function" ? resolveTaskLink : null, refreshActiveTasks'),
    { window: win, document: doc, Intl, Date, URLSearchParams, CSS: { escape: x => x }, uatRequest: async (path, method, data, options) => { calls.push(path); return handler(path, options); } });
  return { ...methods, nodes, get, doc, calls, win, respond: fn => { handler = fn; } };
}

test('native deep link loads only the exact authorized task and checks the requested view', async () => {
  const h = harness();
  const task = {id:'task:one',source:'general',done:false,my_checked:true};
  h.respond(async () => ({task}));
  assert.equal((await h.resolveTaskLink('?task=task%3Aone&view=completed')).task, task);
  assert.equal(h.calls[0], '/tasks/detail?id=task%3Aone');
  assert.equal(await h.resolveTaskLink('?task=task%3Aone&view=active'), null);
  assert.equal(await h.resolveTaskLink('?task=task%3Atwo&view=completed'), null);
  assert.equal(await h.resolveTaskLink('?task=task%3Aone&task=task%3Atwo'), null);
});

test('automatic My Task refresh applies new assignments and retains the current completed page', async () => {
  const h = harness();
  await h.refreshActiveTasks();
  await h.refreshCompletedTasks(1);
  h.setPage(2);
  h.respond(async path => path.startsWith('/tasks/completed') ? completedData(2) : activeData('New assigned task'));
  await h.refreshTasksAutomatically();
  assert.equal(h.get('task-active').replacements, 2);
  assert(h.calls.includes('/tasks/completed?page=2'));
  assert.match(h.get('task-page-info').textContent, /หน้า 2/);
});

test('unchanged automatic responses do not replace task controls or completed history DOM', async () => {
  const h = harness();
  await h.refreshActiveTasks();
  await h.refreshCompletedTasks(1);
  await h.refreshTasksAutomatically();
  assert.equal(h.get('task-active').replacements, 1);
  assert.equal(h.get('task-finished').replacements, 1);
});

test('automatic refresh pauses for open forms and unsaved date input', () => {
  const h = harness();
  assert.equal(h.canRefreshTasks(), true);
  h.get('task-form').hidden = false;
  assert.equal(h.canRefreshTasks(), false);
  h.get('task-form').hidden = true;
  h.get('personal-task-form').hidden = false;
  assert.equal(h.canRefreshTasks(), false);
  h.get('personal-task-form').hidden = true;
  h.get('task-active').querySelectorAll = () => [{value:'2030-06-15',defaultValue:''}];
  assert.equal(h.canRefreshTasks(), false);
});

test('a background response arriving after a local mutation starts is discarded', async () => {
  const h = harness();
  await h.refreshActiveTasks();
  await h.refreshCompletedTasks(1);
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  h.respond(async path => { await pending; return path.startsWith('/tasks/completed') ? completedData() : activeData('Stale response'); });
  const refreshing = h.refreshTasksAutomatically();
  h.invalidate();
  release();
  assert.equal(await refreshing, false, 'discarded reads need another guarded refresh');
  assert.equal(h.get('task-active').replacements, 1);
  assert.equal(h.get('task-finished').replacements, 1);
});

test('My Task subscribes to task invalidations and acknowledges applied reads', async () => {
  const h = harness();
  h.win.showMyTasks({ planner_role: 'team', planner_tabs: ['w'] });
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.deepEqual(Array.from(h.win.refreshOptions?.areas ?? []), ['tasks']);
  assert.equal(await h.refreshTasksAutomatically(), true);
});

test('a background response does not erase a draft entered while the request was pending', async () => {
  const h = harness();
  await h.refreshActiveTasks();
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  h.respond(async path => { await pending; return path.startsWith('/tasks/completed') ? completedData() : activeData('New task'); });
  const refreshing = h.refreshTasksAutomatically();
  h.get('task-active').querySelectorAll = () => [{value:'2030-06-14',defaultValue:''}];
  release();
  await refreshing;
  assert.equal(h.get('task-active').replacements, 1);
});

test('changed task data retains expanded task details', async () => {
  const h = harness();
  await h.refreshActiveTasks();
  const oldDetails = { closest: () => ({ dataset: {taskId:'task:one'} }) };
  const newDetails = { open:false, closest: oldDetails.closest };
  h.get('tomorrow-tasks').querySelectorAll = selector => selector.includes('[open]') ? [oldDetails] : [newDetails];
  h.respond(async path => path.startsWith('/tasks/completed') ? completedData() : activeData('Updated assignment'));
  await h.refreshTasksAutomatically();
  assert.equal(newDetails.open, true);
});

test('failed background reads retain both visible lists', async () => {
  const h = harness();
  await h.refreshActiveTasks();
  await h.refreshCompletedTasks(1);
  h.respond(async path => {
    if (path.startsWith('/tasks/completed')) throw new Error('offline');
    return activeData('Should not partially apply');
  });
  await assert.rejects(h.refreshTasksAutomatically(), /offline/);
  assert.equal(h.get('task-active').replacements, 1);
  assert.equal(h.get('task-finished').replacements, 1);
});

test('automatic task requests propagate the scheduler abort signal to both reads', async () => {
  const h = harness();
  await h.refreshActiveTasks();
  await h.refreshCompletedTasks(1);
  const controller = new AbortController();
  let signalsSeen = 0;
  h.respond(async (path, options) => {
    assert.equal(options.signal, controller.signal);
    signalsSeen++;
    return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('timed out')), { once: true }));
  });
  const pending = h.refreshTasksAutomatically({ signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, /timed out/);
  assert.equal(signalsSeen, 2);
  assert.equal(h.get('task-active').replacements, 1);
  assert.equal(h.get('task-finished').replacements, 1);
});

