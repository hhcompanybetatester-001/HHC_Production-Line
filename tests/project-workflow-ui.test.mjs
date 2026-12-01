import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import {
  applySuggestions, buildExtension, createDraft, editStageOrder, eligibility, locateArtifact, mergeWorkflowEdits,
  predecessorRevisionHeading, publishPreview, retryingMutation, uploadArtifact, workflowStageStatusText
} from '../public/workflows.js';

const id = value => '00000000-0000-4000-8000-' + String(value).padStart(12, '0');
const config = {
  title: 'ทีมผลิต',
  starts_on: '2026-11-24',
  delivery_on: '2026-12-04',
  stages: [
    { id: id(1), title: 'Plot', work_due: '2026-11-26', review_due: '2026-11-27' },
    { id: id(2), title: 'Editing', work_due: '2026-12-02', review_due: '2026-12-04' }
  ]
};

test('submit-through stage copy says direct handoff while reviewed stages retain approval copy',()=>{
  const direct={completion_mode:'submit'};
  const reviewed={completion_mode:'review'};
  assert.equal(workflowStageStatusText(direct,'completed'),'ส่งต่อแล้ว');
  assert.equal(predecessorRevisionHeading(direct),'ฉบับส่งตรงจากขั้นตอนก่อนหน้า');
  assert.equal(workflowStageStatusText(reviewed,'approved'),'อนุมัติแล้ว');
  assert.equal(predecessorRevisionHeading(reviewed),'ฉบับอนุมัติจากขั้นตอนก่อนหน้า');
});

test('normal project opens its planner action while task links require a complete matching tuple', async () => {
  const source = (await readFile(new URL('../public/workflows.js', import.meta.url), 'utf8'))
    .replace(/^export /gm, '')
    .replace(/  boot\(\);\s*\}\s*if \(typeof document[\s\S]*$/, '  return boot();\n}');
  const projectId = id(30), stageId = id(31), reviewer = id(32), planner = id(33), slot = id(34), round = id(35);
  const plan = { ...config, cutoff:'23:59', timezone:'Asia/Bangkok',
    day_policy:{mode:'calendar',weekdays:[1,2,3,4,5],holidays:[]},
    stages:[{...config.stages[0],id:stageId,assignee_id:id(36),reviewers:[{id:slot,reviewer_id:reviewer}]}] };
  const detail = {id:projectId,title:'Planner review',status:'active',config:plan,plan,
    capabilities:{plan:true,replace:true,review:true},
    runtime:{current_index:0,extensions:[],stages:[{id:stageId,status:'review',
      rounds:[{id:round,revision_id:id(37),status:'pending',slots:[{id:slot,reviewer_id:reviewer,status:'pending'}]}],
      submissions:[{id:id(37),revision:1,review_artifact_id:id(38),artifact_ids:[id(38)]}]}]}};
  async function open(search, actor) {
    const nodes = new Map();
    const listeners = {};
    const get = name => {
      if (['wf-draft','wf-settings','wf-artifact','wf-linked-action'].includes(name)) return null;
      if (!nodes.has(name)) nodes.set(name,{dataset:{},innerHTML:'',removeAttribute(){},setAttribute(){},addEventListener(){},
        focus(){},showModal(){this.open=true;},querySelector:()=>null});
      return nodes.get(name);
    };
    const calls = [];
    const window = {addEventListener(){},startAutoRefresh(){return {stop(){}};},
      async uatRequest(path) {
        calls.push(path);
        return path.endsWith('/context') ? {profile:{user_id:actor},people:[{user_id:id(39),full_name:'Synthetic backup'}]} : detail;
      }};
    await runInNewContext(source+'\ninitialize()',{
      URLSearchParams, location:{search,hash:''}, window, Intl, Date,
      document:{getElementById:get,addEventListener(event,callback){listeners[event]=callback;}}
    });
    return {get,calls,click: listeners.click};
  }
  const projectQuery='?project='+projectId;
  const task='workflow:review:'+round+':'+slot;
  const normal=await open(projectQuery,planner);
  assert.match(normal.get('wf-content').innerHTML,/data-wf="open-replace"/);
  const control={dataset:{wf:'open-replace'},closest(selector){
    return selector==='[data-slot]' ? {dataset:{slot}} : {dataset:{wfStage:stageId}};
  }};
  normal.click({target:{closest:()=>control}});
  assert.equal(normal.get('wf-dialog').open,true);
  assert.match(normal.get('wf-dialog-content').innerHTML,/Synthetic backup/);
  for (const partial of ['&stage='+stageId,'&task='+task]) {
    const rejected=await open(projectQuery+partial,reviewer);
    assert.equal(rejected.calls.length,0);
    assert.match(rejected.get('wf-feedback').textContent,/ลิงก์งานโครงการไม่ถูกต้อง/);
  }
  const linked=await open(projectQuery+'&stage='+stageId+'&task='+task,reviewer);
  assert.match(linked.get('wf-content').innerHTML,/id="wf-linked-review"/);
  assert.match(linked.get('wf-content').innerHTML,new RegExp('&amp;artifact='+id(38)));
});

test('draft copies the server policy and stage moves preserve identities and dates', () => {
  const defaults = { timezone: 'Asia/Bangkok', cutoff: '23:59', day_policy: {
    mode: 'calendar', weekdays: [1, 2, 3, 4, 5], holidays: []
  } };
  const draft = createDraft(defaults, () => id(3));
  draft.day_policy.weekdays.pop();
  assert.equal(defaults.day_policy.weekdays.length, 5);
  assert.equal(draft.cutoff, '23:59');
  editStageOrder(draft.stages, 'add', '', () => id(4));
  editStageOrder(draft.stages, 'up', id(4));
  assert.deepEqual(draft.stages.map(stage => stage.id), [id(4), id(3)]);
  editStageOrder(draft.stages, 'remove', id(3));
  editStageOrder(draft.stages, 'remove', id(4));
  assert.equal(draft.stages.length, 1);
});

test('suggested dates change only automatic milestones, with stale responses discarded', async () => {
  const draft = structuredClone(config);
  draft.stages[0].manual_work_due = true;
  const preview = {
    suggestions: [{ stage_id: id(1), work_due: '2026-11-27', review_due: '2026-11-28' }]
  };
  const writes = [];
  let version = 1;
  const outdated = publishPreview(async () => { version++; return preview; }, draft, () => version, value => writes.push(value));
  assert.equal(await outdated, false);
  assert.deepEqual(writes, []);
  assert.equal(applySuggestions(draft, preview.suggestions), true);
  assert.equal(draft.stages[0].work_due, '2026-11-26');
  assert.equal(draft.stages[0].review_due, '2026-11-28');
  draft.stages[0].manual_work_due = false;
  assert.equal(applySuggestions(draft, preview.suggestions), true);
  assert.equal(draft.stages[0].work_due, '2026-11-27');
});

test('required review slots and backup choices enforce distinct reviewer identities', () => {
  const stage = {
    assignee_id: id(10),
    reviewers: [
      { reviewer_id: id(11), backup_id: id(12) },
      { reviewer_id: id(13), backup_id: null }
    ]
  };
  const people = [10, 11, 12, 13, 14].map(value => ({ user_id: id(value) }));
  assert.deepEqual(eligibility(people, stage, 0, 'backup_id').map(person => person.user_id), [id(12), id(14)]);
  assert.deepEqual(eligibility(people, stage, 0, 'reviewer_id').map(person => person.user_id), [id(11), id(14)]);
  assert.deepEqual(eligibility(people, stage, 1, 'backup_id').map(person => person.user_id), [id(12), id(14)]);
});

test('stale draft and Admin settings rebase disjoint edits on the latest saved version', () => {
  const prior = structuredClone(config);
  const mine = structuredClone(prior);
  mine.stages[0].brief = 'My stage brief';
  const remote = { ...prior, title: 'Project name from another planner' };
  const { value, conflicts } = mergeWorkflowEdits(prior, mine, remote);
  assert.deepEqual(conflicts, []);
  assert.equal(value.title, remote.title);
  assert.equal(value.stages[0].brief, 'My stage brief');

  const defaults = { version: 1, cutoff: '23:59', day_policy: { mode: 'working', holidays: [] } };
  const holidays = { ...defaults.day_policy, holidays: ['2026-12-10'] };
  const latest = { ...defaults, version: 2, cutoff: '20:45' };
  assert.deepEqual(mergeWorkflowEdits(defaults, { ...defaults, day_policy: holidays }, latest), {
    value: { ...latest, day_policy: holidays }, conflicts: []
  });
});

test('overlapping values and reorder conflicts retain both choices until resolved', () => {
  const mine = structuredClone(config);
  mine.title = 'Local title';
  mine.stages.reverse();
  const remote = structuredClone(config);
  remote.title = 'Remote title';
  remote.stages[0].title = 'Remote stage name';
  const { value, conflicts } = mergeWorkflowEdits(config, mine, remote);
  assert.deepEqual(conflicts.map(conflict => conflict.path), [['title'], ['stages']]);
  assert.deepEqual(conflicts[0], { path: ['title'], local: mine.title, remote: remote.title, milestone: false });
  assert.deepEqual(conflicts[1].remote, remote.stages);
  assert.deepEqual(value, mine);
});

test('manual date and reset are one conflict while automatic display dates are derived', () => {
  const base = structuredClone(config);
  base.stages[0].manual_work_due = true;
  base.stages[0].manual_review_due = false;
  const local = structuredClone(base);
  local.stages[0].manual_work_due = false;
  local.stages[0].review_due = '2026-11-28';
  const remote = structuredClone(base);
  remote.stages[0].work_due = '2026-11-27';
  remote.stages[0].review_due = '2026-11-29';
  const merged = mergeWorkflowEdits(base, local, remote);
  assert.deepEqual(merged.conflicts, [{
    path: ['stages', 0, 'work_due'], local: { date: '', manual: false },
    remote: { date: '2026-11-27', manual: true }, milestone: true
  }]);
  assert.equal(merged.value.stages[0].manual_work_due, false);
});

test('failed mutation keeps the same key for an identical command and issues a new key for changed input', async () => {
  let sequence = 0;
  const calls = [];
  const send = retryingMutation(async (path, method, data) => {
    calls.push(data);
    if (calls.length === 1) throw new Error('network issue');
    return data;
  }, () => id(++sequence));
  const command = { version: 4, action: 'decide', payload: { reason: 'ขอแก้เสียง' } };
  await assert.rejects(send('/workflows/project/commands', 'POST', command), /network issue/);
  await send('/workflows/project/commands', 'POST', command);
  await send('/workflows/project/commands', 'POST', { ...command, version: 5 });
  assert.equal(calls[0].request_id, calls[1].request_id);
  assert.notEqual(calls[1].request_id, calls[2].request_id);
  assert.equal(command.request_id, undefined);
});

test('extension submits only explicitly changed dates and requires confirmation of a new delivery day', () => {
  const detail = { plan: config, schedule_version: 3 };
  const request = { id: id(9), stage_id: id(2), proposed_due_on: '2026-12-03' };
  const dates = config.stages.map(stage => ({ ...stage }));
  dates[1].work_due = '2026-12-03';
  assert.deepEqual(buildExtension(detail, request, 'approve', 'ปรับตามที่ขอ', dates, config.delivery_on, false), {
    extension_id: id(9), decision: 'approve', reason: 'ปรับตามที่ขอ', expected_schedule_version: 3,
    changes: [{ stage_id: id(2), work_due: '2026-12-03', review_due: '2026-12-04' }],
    confirm_final_change: false
  });
  assert.throws(() => buildExtension(detail, request, 'approve', 'ปรับตามที่ขอ', dates, '2026-12-05', false));
  assert.deepEqual(buildExtension(detail, request, 'reject', 'คงกำหนดเดิม', dates, '2026-12-05', false).changes, []);
});

test('retrying an artifact upload reuses the immutable reservation and exact bytes', async () => {
  let fail = true;
  const calls = [];
  const state = new WeakMap();
  const request = async (path, method, data) => {
    calls.push([path, method, data]);
    if (method === 'PUT' && fail) throw new Error('connection lost');
    return { id: id(8), uploaded: method === 'PUT' };
  };
  const file = new File(['immutable'], 'plot.txt', { type: 'text/plain' });
  await assert.rejects(uploadArtifact(request, state, id(1), id(2), file, () => id(8)));
  fail = false;
  assert.equal(await uploadArtifact(request, state, id(1), id(2), file, () => id(9)), id(8));
  assert.equal(calls[0][2].id, calls[2][2].id);
  assert.equal(calls[0][2].sha256_hex, '3e58bada6a180c0d7f817bdae51fba96a461575b309bfbc17a6918d20c6617c7');
  assert.equal(calls[3][2], file);
  await assert.rejects(uploadArtifact(request, state, id(1), id(2),
    new File([new Uint8Array(20 * 1024 * 1024 + 1)], 'big.txt', { type: 'text/plain' })));
  assert.equal(calls.length, 4);
});

test('retrying a committed submission with a lost response reuses its verified file and request UUID', async () => {
  const uploads = new WeakMap();
  const file = new File(['retained Plot'], 'plot.txt', { type: 'text/plain' });
  const commands = [];
  let reserveCalls = 0;
  let byteWrites = 0;
  let revisions = 0;
  const request = async (path, method, data) => {
    if (path.endsWith('/commands')) {
      commands.push(data);
      if (!revisions) {
        revisions++;
        throw new Error('commit reached database, response lost');
      }
      assert.deepEqual(data, commands[0]);
      return { submitted: true };
    }
    if (method === 'POST') {
      reserveCalls++;
      assert.equal(revisions, 0, 'a committed stage no longer accepts upload reservations');
      return { id: data.id, uploaded: false };
    }
    byteWrites++;
    return { uploaded: true };
  };
  const mutate = retryingMutation(request, () => id(30));
  const submit = async () => {
    const artifactId = await uploadArtifact(request, uploads, id(1), id(2), file, () => id(20));
    return mutate('/workflows/project/commands', 'POST', {
      version: 5, action: 'submit', payload: { stage_id: id(2), body: 'Plot', artifact_ids: [artifactId] }
    });
  };
  await assert.rejects(submit(), /response lost/);
  assert.deepEqual(await submit(), { submitted: true });
  assert.equal(commands.length, 2);
  assert.equal(revisions, 1);
  assert.equal(reserveCalls, 1);
  assert.equal(byteWrites, 1);
});

test('report artifact query selects exact submitted evidence from the current project only', () => {
  const archived = { id: id(80), revision: 1, artifact_ids: [id(90)] };
  const latest = { id: id(81), revision: 2, artifact_ids: [id(91)] };
  const detail = { runtime: { stages: [{ id: id(1), submissions: [archived, latest] }] } };
  assert.deepEqual(locateArtifact(detail, id(90)), { stageId: id(1), revision: archived });
  assert.equal(locateArtifact(detail, id(99)), null);
  assert.equal(locateArtifact(detail, '../other'), null);
  assert.equal(locateArtifact({}, id(90)), null);
});

test('inbox uses a 15-second visibility/edit guard and deep-links only to scoped workflow items', async () => {
  const source = await readFile(new URL('../public/workflow-inbox.js', import.meta.url), 'utf8');
  const calls = [];
  let refresh;
  const panel = { hidden: true, getClientRects: () => [1], addEventListener() {}, querySelector: () => ({}) };
  const nodes = { 'workflow-inbox': panel, 'workflow-inbox-items': {}, 'workflow-inbox-status': {} };
  const form = { hidden: true };
  const document = { hidden: false, documentElement: { dataset: {} }, activeElement: null,
    getElementById: name => nodes[name], querySelector: () => null,
    querySelectorAll: selector => selector.startsWith('#personal-task-form') ? [form] : [] };
  const window = {
    startAutoRefresh(options) { refresh = options; return { request() {}, stop() {} }; }
  };
  runInNewContext(source, {
    window, document, URL, Intl, Date, encodeURIComponent,
    async uatRequest(path) {
      calls.push(path);
      return {
        projects: [{ id: id(1), title: 'โครงการ' }],
        tasks: [{ project_id: id(1), kind: 'review', title: '<img onerror=alert(1)>', due_on: '2026-11-28' }],
        notifications: []
      };
    }
  });
  await window.showWorkflowInbox({ user_id: id(5) });
  assert.equal(refresh.interval, 15000);
  assert.equal(refresh.canRefresh(), true);
  form.hidden = false;
  assert.equal(refresh.canRefresh(), false);
  form.hidden = true;
  document.hidden = true;
  assert.equal(refresh.canRefresh(), false);
  assert.deepEqual(calls, ['/workflows']);
  assert.ok(nodes['workflow-inbox-items'].innerHTML.includes('/workflows.html?project=' + id(1)));
  assert.ok(!nodes['workflow-inbox-items'].innerHTML.includes('<img'));
});

test('inbox page buttons keep the requested cursor through refresh and link to truncated content', async () => {
  const source = await readFile(new URL('../public/workflow-inbox.js', import.meta.url), 'utf8');
  const calls = [];
  let refresh;
  const nodes = Object.fromEntries(['', '-items', '-status', '-pages', '-previous', '-next', '-page']
    .map(suffix => ['workflow-inbox' + suffix, {
      hidden: true, getClientRects: () => [1],
      addEventListener(name, handler) { this[name] = handler; }
    }]));
  const document = { hidden: false, documentElement: { dataset: {} }, activeElement: null,
    getElementById: name => nodes[name], querySelector: () => null, querySelectorAll: () => [] };
  const window = { startAutoRefresh(options) { refresh = options.refresh; return { stop() {} }; } };
  const cursor = id(50);
  const secondPage = '/workflows?after=' + cursor + '&limit=50';
  runInNewContext(source, {
    window, document, URL, Intl, Date, encodeURIComponent,
    async uatRequest(path) {
      calls.push(path);
      if (path === secondPage) return {
        projects: [{ id: id(51), title: 'โครงการถัดไป' }],
        tasks: [{ project_id: id(51), kind: 'work', brief: 'Preview', brief_truncated: true }],
        notifications: [{ project_id: id(51), message: 'Notice', message_truncated: true }],
        has_more: false, next_cursor: null, total_projects: 51
      };
      return { projects: [], tasks: [], notifications: [], has_more: true, next_cursor: cursor, total_projects: 51 };
    }
  });
  await window.showWorkflowInbox({ user_id: id(1) });
  await nodes['workflow-inbox-next'].click();
  assert.equal(nodes['workflow-inbox-next'].disabled, true);
  assert.equal(nodes['workflow-inbox-previous'].disabled, false);
  assert.match(nodes['workflow-inbox-page'].textContent, /หน้าโครงการ 2/);
  assert.ok(nodes['workflow-inbox-items'].innerHTML.includes('อ่านบรีฟและรายละเอียดทั้งหมด'));
  assert.ok(nodes['workflow-inbox-items'].innerHTML.includes(id(51) + '#wf-history'));
  await refresh();
  await nodes['workflow-inbox-previous'].click();
  assert.deepEqual(calls, ['/workflows', secondPage, secondPage, '/workflows']);
});
