import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';

const source = await readFile(new URL('../public/my-tasks.js', import.meta.url), 'utf8');
const homeSource = await readFile(new URL('../public/task-home.js', import.meta.url), 'utf8');
const activeData = title => ({ today: '2030-06-15', tasks: [{ id: 'task:one', title, source: 'general', due_at: '2030-06-15T17:00:00+07:00', done: false }] });
const completedData = (page = 1) => ({ page, page_size: 50, total: 51, tasks: [{ id: 'task:done', title: 'Completed task', source: 'general', completed_at: '2030-06-14T12:00:00Z', done: true }] });

function harness({ taskHome, search } = {}) {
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
  const win = { addEventListener() {}, startAutoRefresh(options) { win.refreshOptions = options; return {stop(){},request(){}}; },
    location: search ? {search} : undefined, createTaskHome: taskHome ? () => taskHome : undefined };
  const exported = source.replace(/\}\)\(\);\s*$/, `return { refreshActiveTasks, refreshCompletedTasks, refreshTasksAutomatically, canRefreshTasks, invalidate: () => { taskRefreshGeneration++; }, setPage: page => { finishedPage = page; } }; })();`);
  const methods = runInNewContext(exported.replace('return { refreshActiveTasks', 'return { resolveTaskLink: typeof resolveTaskLink === "function" ? resolveTaskLink : null, refreshActiveTasks'),
    { window: win, document: doc, Intl, Date, URLSearchParams, CSS: { escape: x => x }, uatRequest: async (path, method, data, options) => { calls.push(path); return handler(path, options); } });
  return { ...methods, nodes, get, doc, calls, win, respond: fn => { handler = fn; } };
}

test('native deep link loads only the exact authorized task and checks the requested view', async () => {
  const h = harness();
  const task = {id:'task:one',source:'general',done:false,my_checked:true};
  h.respond(async () => ({task}));
  assert.equal((await h.resolveTaskLink('?task=task%3Aone&view=completed')).task.id, task.id);
  assert.equal((await h.resolveTaskLink('?task=task%3Aone&view=completed')).task.can_reopen, true);
  assert.equal(h.calls[0], '/tasks/detail?id=task%3Aone');
  assert.equal(await h.resolveTaskLink('?task=task%3Aone&view=active'), null);
  assert.equal(await h.resolveTaskLink('?task=task%3Atwo&view=completed'), null);
  assert.equal(await h.resolveTaskLink('?task=task%3Aone&task=task%3Atwo'), null);
  const count = h.calls.length;
  assert.equal(await h.resolveTaskLink('?task='+'x'.repeat(257)), null);
  assert.equal(h.calls.length, count);
});

test('a background refresh clears a linked task that loses current source authorization', async () => {
  const taskId='task:linked';
  const updates=[];
  const taskHome = {
    canRefresh:()=>true, renderActive(){}, renderCompleted(){}, refreshContext(){},
    linkedTaskId:()=>taskId, updateLinkedTask(task){updates.push(task);}
  };
  const h=harness({taskHome,search:'?task=task%3Alinked&view=completed'});
  let unauthorized=true;
  h.respond(async path=>{
    if (path.startsWith('/tasks/detail')) {
      if (unauthorized) throw Object.assign(new Error('not found'),{status:404});
      return {task:{id:taskId,done:true}};
    }
    return path.startsWith('/tasks/completed') ? completedData() : activeData('Still assigned elsewhere');
  });
  assert.equal(await h.refreshTasksAutomatically(),true);
  assert.equal(updates[0],null);
  assert(h.calls.includes('/tasks/detail?id=task%3Alinked'));
  unauthorized=false;
  assert.equal(await h.refreshTasksAutomatically(),true);
  assert.equal(updates[1].id,taskId);
  assert.equal(updates[1].can_reopen,true);
});

test('a transient failure leaves linked details intact and an older denied read cannot clear a new view', async () => {
  const updates=[];
  const taskHome={canRefresh:()=>true,renderActive(){},renderCompleted(){},refreshContext(){},
    linkedTaskId:()=>'task:linked',updateLinkedTask(task){updates.push(task);}};
  const h=harness({taskHome,search:'?task=task%3Alinked&view=completed'});
  const response = path=>path.startsWith('/tasks/completed') ? completedData() : activeData('Current');
  h.respond(async path=>{
    if (path.startsWith('/tasks/detail')) throw Object.assign(new Error('source temporarily unavailable'),{status:503});
    return response(path);
  });
  await assert.rejects(h.refreshTasksAutomatically(), /temporarily unavailable/);
  assert.deepEqual(updates,[]);
  let deny;
  h.respond(path=>path.startsWith('/tasks/detail') ? new Promise((_,reject)=>{deny=reject;}) : response(path));
  const refreshing=h.refreshTasksAutomatically();
  h.setPage(2);
  deny(Object.assign(new Error('not found'),{status:404}));
  assert.equal(await refreshing,false);
  assert.deepEqual(updates,[]);
});

test('an off-page completed link remains reopenable, leaves pagination intact, and is cleared on reassignment', async () => {
  const taskId='task:off-page';
  const h=harness();
  h.respond(async () => ({task:{id:taskId,title:'Exact completed task',source:'general',my_checked:true,done:false}}));
  const {task}=await h.resolveTaskLink('?task=task%3Aoff-page&view=completed');
  const nodes=new Map(), rendered=[];
  const element=(_tag,text,className)=>{
    return {textContent:text ?? '',className,dataset:{},children:[],classList:{add(){},remove(){}},
      append(...children){this.children.push(...children);},replaceChildren(...children){this.children=children;},
      querySelector:()=>null,querySelectorAll:()=>[],setAttribute(){},addEventListener(){},focus(){}};
  };
  const get=id=>{if (!nodes.has(id)) nodes.set(id,element('div')); return nodes.get(id);};
  const window={addEventListener(){},matchMedia:()=>({matches:false})};
  runInNewContext(homeSource,{window,document:{getElementById:get,activeElement:null},Intl,Date});
  const home=window.createTaskHome({element,isChanging:()=>false,card(item,options){rendered.push({item,options});return element('article');}});
  const page=completedData();
  home.renderActive(activeData('Unrelated'));
  home.renderCompleted(page);
  home.openLinkedTask(task,'completed');
  assert(rendered.some(({item,options})=>item.id===taskId && item.can_reopen===true && options.completed));
  assert.equal(page.tasks.length,1);
  const cardIds=()=>get('task-finished').children.map(child=>child.dataset.taskId);
  assert.deepEqual(cardIds(),[taskId,'task:done']);
  home.updateLinkedTask(null,taskId);
  assert.deepEqual(cardIds(),['task:done']);
  assert.match(get('task-detail').children[0].children[2].textContent,/บัญชีปัจจุบัน/);
  assert.equal(page.tasks.length,1);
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

