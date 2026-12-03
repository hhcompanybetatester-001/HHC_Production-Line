import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hubSourceApi } from '../hub-source-api.mjs';

const origin = 'http://127.0.0.1:56420';
const actor = '10000000-0000-4000-8000-000000000001';
const otherActor = '10000000-0000-4000-8000-000000000002';
const project = '20000000-0000-4000-8000-000000000001';
const stage = '20000000-0000-4000-8000-000000000002';
const round = '20000000-0000-4000-8000-000000000003';
const slot = '20000000-0000-4000-8000-000000000004';
const extension = '20000000-0000-4000-8000-000000000005';
const revision = '20000000-0000-4000-8000-000000000006';
const artifact = '20000000-0000-4000-8000-000000000007';
const completedSubmission = '20000000-0000-4000-8000-000000000008';
const token = 'synthetic.jwt.token';
const env = { APP_ENV: 'UAT', HUB_SOURCE_API_ENABLED: 'true' };

const native = [
  { id: 'task:current', source: 'general', title: 'งานปัจจุบัน', description: 'รายละเอียด',
    assigned_by: 'หัวหน้าทีม', assigned_at: '2026-11-28T01:00:00Z', due_at: '2026-11-29T10:00:00Z',
    done: false, planned_on: '2026-11-29', my_checked: null, my_checked_at: null },
  { id: 'work:completed', source: 'work', title: 'งานที่ติ๊กแล้ว', description: '',
    assigned_by: null, assigned_at: '2026-11-20T01:00:00Z', due_at: null,
    done: false, planned_on: null, my_checked: true, my_checked_at: '2026-11-27T03:00:00Z' },
];

const workflowPage = {
  contract_version: 'production_tasks_v2',
  tasks: [
    { kind: 'work', id: `${project}:${stage}`, project_id: project, stage_id: stage,
      stage_type: 'video_pod', title: 'เรียบเรียง', clip_title: 'โครงการตัวอย่าง', brief: 'ทำงานตามบรีฟ',
      project_version: 4, responsibility_actor_id: actor, queue_at: '2026-11-28T02:00:00Z',
      original_due_on: '2026-12-01', revised_due_on: null, submission_id: null, revision: null,
      round_id: null, slot_id: null, completed_at: null, due_on: '2026-12-01', available_at: '2026-11-28T02:00:00Z' },
    { kind: 'review', id: `${round}:${slot}`, project_id: project, stage_id: stage, round_id: round, slot_id: slot,
      submission_id: revision, revision: 1, stage_type: 'video_pod',
      title: 'ตรวจงาน', clip_title: 'โครงการตัวอย่าง', brief: 'ตรวจทุกเฟรม', project_version: 4,
      responsibility_actor_id: actor, queue_at: '2026-11-28T03:00:00Z', original_due_on: '2026-12-02',
      revised_due_on: null, completed_at: null, due_on: '2026-12-02', available_at: '2026-11-28T03:00:00Z' },
    { kind: 'extension', id: extension, extension_id: extension, project_id: project, stage_id: stage,
      stage_type: 'video_pod', title: 'อนุมัติขยายเวลา', clip_title: 'โครงการตัวอย่าง', brief: 'พิจารณาเหตุผล',
      project_version: 4, responsibility_actor_id: actor, queue_at: '2026-11-28T04:00:00Z',
      original_due_on: '2026-12-03', revised_due_on: null, submission_id: null, revision: null,
      round_id: null, slot_id: null, completed_at: null, due_on: '2026-12-03', available_at: '2026-11-28T04:00:00Z' },
  ],
  has_more: false,
  next_cursor: null,
};
const workflowCompletedPage = {
  contract_version: 'production_tasks_v2',
  tasks: [{ kind: 'work', project_id: project, stage_id: stage, stage_type: 'video_pod',
    title: 'เรียบเรียง', clip_title: 'โครงการตัวอย่าง', brief: 'ทำงานตามบรีฟ', project_version: 5,
    responsibility_actor_id: actor, queue_at: '2026-11-28T02:00:00Z', original_due_on: '2026-12-01',
    revised_due_on: null, submission_id: completedSubmission, revision: 1, round_id: null, slot_id: null,
    completed_at: '2026-11-28T05:00:00Z', due_on: '2026-12-01', available_at: '2026-11-28T02:00:00Z' }],
  has_more: false, next_cursor: null,
};
const workflowListPage = {
  projects: [], tasks: [], notifications: [], has_more: false, next_cursor: null,
  production_tasks_v2: {
    contract_version: 'production_tasks_v2', active: workflowPage.tasks, completed: workflowCompletedPage.tasks,
  },
};
const emptyWorkflowReply = () => ({ ...structuredClone(workflowListPage),
  production_tasks_v2: { contract_version: 'production_tasks_v2', active: [], completed: [] } });

function dependencies(overrides = {}) {
  const calls = [];
  const replies = {
    profile: { user_id: actor, planner_tabs: ['w'] },
    tasks: { tasks: native },
    tasks_completed: { page: 1, page_size: 50, total: 2, tasks: [
      { ...native[1], completed_at: '2026-11-27T03:00:00Z', can_reopen: true },
      { id: 'task:revoked', source: 'general', title: 'ห้ามแสดงหลังย้ายงาน', description: '',
        assigned_by: null, assigned_at: null, due_at: null, done: false, planned_on: null,
        my_checked: true, my_checked_at: '2026-11-26T03:00:00Z', completed_at: '2026-11-26T03:00:00Z', can_reopen: false },
    ] },
    workflow_list: workflowListPage,
    workflow_detail: {
      id: project,
      status: 'active',
      capabilities: { plan: true },
      plan: { stages: [{ id: stage, review_video: true, assignee_id: actor }] },
      runtime: { stages: [{ id: stage,
        status: 'review',
        rounds: [{ id: round, revision_id: revision, status: 'pending', slots: [{ id: slot, reviewer_id: actor, status: 'pending' }] }],
        submissions: [{ id: revision, review_artifact_id: artifact, artifact_ids: [artifact] }],
      }], extensions: [{ id: extension, stage_id: stage, status: 'pending' }] },
    },
    ...overrides.replies,
  };
  return {
    calls,
    deps: {
      async rpc(received, name, payload = {}) {
        calls.push({ token: received, name, payload });
        const reply = replies[name];
        if (reply instanceof Error) throw reply;
        return typeof reply === 'function' ? reply(payload, calls) : structuredClone(reply);
      },
      ...overrides.deps,
    },
  };
}

function request(path, { method = 'GET', authorization = `Bearer ${token}`, body, taskTitles } = {}) {
  return new Request(origin + path, { method, headers: { ...(authorization ? { authorization } : {}),
    ...(taskTitles ? { 'X-Hamhang-Task-Titles': taskTitles } : {}) }, body,
    ...(body instanceof ReadableStream ? { duplex: 'half' } : {}) });
}

test('Hub active projection uses current native and actionable workflow tasks without notifications', async () => {
  const { deps, calls } = dependencies();
  const response = await hubSourceApi(request('/api/hub/tasks?view=active&page=1'), env, deps);
  assert.equal(response.status, 200);
  const page = await response.json();
  assert.equal(page.view, 'active');
  assert.equal(page.contractVersion, 'production_tasks_v2');
  assert.equal(page.page, 1);
  assert.equal(page.pageSize, 20);
  assert.equal(page.total, 4);
  assert.equal(page.hasMore, false);
  assert.deepEqual(page.items.map(item => [item.source, item.id]), [
    ['general', 'task:current'],
    ['workflow_work', `workflow:work:${project}:${stage}`],
    ['workflow_review', `workflow:review:${round}:${slot}`],
    ['workflow_extension', `workflow:extension:${extension}`],
  ]);
  assert.deepEqual(page.items[1], {
    id: `workflow:work:${project}:${stage}`, source: 'workflow_work', title: 'ส่งงาน · เรียบเรียง',
    description: 'โครงการตัวอย่าง — ทำงานตามบรีฟ', assignedBy: null, assignedAt: '2026-11-28T02:00:00Z', dueAt: null,
    plannedOn: '2026-12-01', done: false, myChecked: null, myCheckedAt: null,
    status: 'active', completedAt: null, canReopen: false, sourceVersion: 4,
    projectId: project, stageId: stage, stageType: 'video_pod', taskKind: 'work', clipTitle: 'โครงการตัวอย่าง',
    responsibilityActorId: actor, queueAt: '2026-11-28T02:00:00Z', originalDueOn: '2026-12-01',
    revisedDueOn: null, submissionId: null, previousSubmissionId:null, revision: null,
    roundId: null, previousRoundId:null, slotId: null,
  });
  assert(calls.every(call => call.token === token));
  assert(!calls.some(call => call.name === 'tasks_completed'));
});

test('stage-v1 is opt-in and keeps native tasks and workflow identities unchanged', async () => {
  const { deps } = dependencies();
  const legacy = await hubSourceApi(request('/api/hub/tasks?view=active&page=1'), env, deps);
  const compact = await hubSourceApi(request('/api/hub/tasks?view=active&page=1', { taskTitles: 'stage-v1' }), env, deps);
  assert.equal(legacy.status, 200);
  assert.equal(compact.status, 200);
  assert.equal(legacy.headers.get('X-Hamhang-Task-Titles'), null);
  assert.equal(compact.headers.get('X-Hamhang-Task-Titles'), 'stage-v1');
  assert.equal(compact.headers.get('cache-control'), 'no-store');
  const old = await legacy.json(), next = await compact.json();
  assert.deepEqual(next.items[0], old.items[0]);
  assert.deepEqual(next.items.slice(1).map(item => item.title), ['เรียบเรียง', 'ตรวจงาน', 'อนุมัติขยายเวลา']);
  assert.deepEqual(next.items.slice(1).map(item => item.taskKind), ['work', 'review', 'extension']);
  for (let index = 1; index < next.items.length; index++) {
    const { title: nextTitle, ...nextRest } = next.items[index];
    const { title: oldTitle, ...oldRest } = old.items[index];
    assert.deepEqual(nextRest, oldRest);
  }
  assert(Buffer.byteLength(JSON.stringify(next)) <= Buffer.byteLength(JSON.stringify(old)));
  const unknown = await hubSourceApi(request('/api/hub/tasks?view=active&page=1', { taskTitles: 'stage-v2' }), env, deps);
  assert.equal(unknown.headers.get('X-Hamhang-Task-Titles'), null);
  assert.deepEqual(await unknown.json(), old);
});

test('stage-v1 supports detail, completed and missing or blank source labels', async () => {
  const reply = structuredClone(workflowListPage);
  reply.production_tasks_v2.active[0].title = null;
  reply.production_tasks_v2.active[1].title = '   ';
  delete reply.production_tasks_v2.active[2].title;
  const { deps } = dependencies({ replies: { tasks: { tasks: [] }, workflow_list: reply } });
  const response = await hubSourceApi(request('/api/hub/tasks?view=active&page=1', { taskTitles: 'stage-v1' }), env, deps);
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).items.map(item => item.title), [null, '', null]);
  const completed = await hubSourceApi(request('/api/hub/tasks?view=completed&page=1', { taskTitles: 'stage-v1' }), env, deps);
  assert.equal(completed.headers.get('X-Hamhang-Task-Titles'), 'stage-v1');
  assert.equal((await completed.json()).items[0].title, 'เรียบเรียง');
  const detail = await hubSourceApi(request('/api/hub/tasks/' + encodeURIComponent(`workflow:review:${round}:${slot}`), { taskTitles: 'stage-v1' }), env, deps);
  assert.equal(detail.headers.get('X-Hamhang-Task-Titles'), 'stage-v1');
  assert.equal((await detail.json()).title, '');
});

test('stage-v1 retains all labels on a full bounded workflow page without increasing JSON bytes', async () => {
  const reply = structuredClone(workflowListPage);
  reply.production_tasks_v2.active = Array.from({ length: 20 }, (_, index) => ({
    ...workflowPage.tasks[0],
    stage_id: `20000000-0000-4000-8000-${String(index + 10).padStart(12, '0')}`,
    title: 'ก'.repeat(100), clip_title: 'ข'.repeat(100), brief: 'ค'.repeat(500),
  }));
  const { deps } = dependencies({ replies: { tasks: { tasks: [] }, workflow_list: reply } });
  const legacy = await hubSourceApi(request('/api/hub/tasks?view=active&page=1'), env, deps);
  const compact = await hubSourceApi(request('/api/hub/tasks?view=active&page=1', { taskTitles: 'stage-v1' }), env, deps);
  assert.equal(legacy.status, 200);
  assert.equal(compact.status, 200);
  const oldText = await legacy.text(), nextText = await compact.text();
  assert(Buffer.byteLength(nextText) <= Buffer.byteLength(oldText));
  assert(Buffer.byteLength(nextText) <= 64 * 1024);
  const old = JSON.parse(oldText), next = JSON.parse(nextText);
  assert.equal(next.items.length, 20);
  assert(next.items.every(item => item.title === 'ก'.repeat(79) && item.responsibilityActorId === actor));
  assert.deepEqual(next.items.map(item => item.id), old.items.map(item => item.id));
});

test('stage-v1 title fits the exact legacy JSON byte budget for escaped and Unicode text', async () => {
  for (const label of ['ก'.repeat(100), '😀'.repeat(100), '"\\'.repeat(150), '  A\u0001 B  ', null, '   ']) {
    const reply = structuredClone(workflowListPage);
    reply.production_tasks_v2.active = [{ ...workflowPage.tasks[0], title: label }];
    const { deps } = dependencies({ replies: { tasks: { tasks: [] }, workflow_list: reply } });
    const legacy = await hubSourceApi(request('/api/hub/tasks?view=active&page=1'), env, deps);
    const compact = await hubSourceApi(request('/api/hub/tasks?view=active&page=1', { taskTitles: 'stage-v1' }), env, deps);
    const oldText = await legacy.text(), nextText = await compact.text();
    assert.equal(legacy.status, 200);
    assert.equal(compact.status, 200);
    assert(Buffer.byteLength(nextText) <= Buffer.byteLength(oldText));
    assert.deepEqual(JSON.parse(nextText).items.map(item => item.id), JSON.parse(oldText).items.map(item => item.id));
  }
});

test('Hub retains legacy linear workflow rows and prefers v2 on an exact typed ID',async()=>{
  const legacy={kind:'work',id:`${project}:${stage}`,project_id:project,stage_id:stage,
    title:'Legacy stage',brief:'Existing linear workflow',due_on:'2026-12-09',
    available_at:'2026-12-02T01:00:00Z',revision_id:null,round_id:null,slot_id:null};
  const reply={projects:[{id:project,title:'Legacy clip',version:3}],tasks:[legacy],notifications:[],
    has_more:false,next_cursor:null,production_tasks_v2:{contract_version:'production_tasks_v2',active:[],completed:[]}};
  const legacyOnly=dependencies({replies:{tasks:{tasks:[]},workflow_list:reply}});
  let response=await hubSourceApi(request('/api/hub/tasks?view=active&page=1'),env,legacyOnly.deps);
  let page=await response.json();
  assert.equal(page.total,1);
  assert.equal(page.items[0].id,`workflow:work:${project}:${stage}`);
  assert.equal(page.items[0].stageType,null);
  assert.equal(page.items[0].clipTitle,'Legacy clip');
  const withV2=structuredClone(reply);
  withV2.production_tasks_v2.active=[workflowPage.tasks[0]];
  const deduped=dependencies({replies:{tasks:{tasks:[]},workflow_list:withV2}});
  response=await hubSourceApi(request('/api/hub/tasks?view=active&page=1'),env,deduped.deps);
  page=await response.json();
  assert.equal(page.total,1);
  assert.equal(page.items[0].stageType,'video_pod');
});

test('Hub completed projection keeps current-permission snapshots and excludes revoked history', async () => {
  const { deps } = dependencies();
  const response = await hubSourceApi(request('/api/hub/tasks?view=completed&page=1'), env, deps);
  assert.equal(response.status, 200);
  const page = await response.json();
  assert.equal(page.contractVersion, 'production_tasks_v2');
  assert.equal(page.total, 2);
  assert.deepEqual(page.items.map(item => item.id), [
    `workflow:work:${project}:${stage}:${completedSubmission}`,'work:completed'
  ]);
  assert.equal(page.items[0].sourceVersion,5);
  assert.equal(page.items[0].submissionId,completedSubmission);
  assert.equal(page.items[0].responsibilityActorId,actor);
  assert.equal(page.items[0].status, 'completed');
  assert.equal(page.items[0].completedAt, '2026-11-28T05:00:00Z');
  assert.equal(page.items[0].canReopen, false);
});

test('Hub detail re-queries current visibility for exact native and typed workflow IDs', async () => {
  const current = dependencies();
  const nativeResponse = await hubSourceApi(request('/api/hub/tasks/' + encodeURIComponent('task:current')), env, current.deps);
  assert.equal(nativeResponse.status, 200);
  assert.equal((await nativeResponse.json()).id, 'task:current');

  const workflowId = `workflow:review:${round}:${slot}`;
  const workflowResponse = await hubSourceApi(request('/api/hub/tasks/' + encodeURIComponent(workflowId)), env, current.deps);
  assert.equal(workflowResponse.status, 200);
  assert.deepEqual(await workflowResponse.json(), {
    contractVersion:'production_tasks_v2', id: workflowId, source: 'workflow_review', title: 'ตรวจงาน · ตรวจงาน', description: 'โครงการตัวอย่าง — ตรวจทุกเฟรม',
    assignedBy: null, assignedAt: '2026-11-28T03:00:00Z', dueAt: null, plannedOn: '2026-12-02',
    done: false, myChecked: null, myCheckedAt: null, status: 'active', completedAt: null, canReopen: false,
    sourceVersion:4,projectId:project,stageId:stage,stageType:'video_pod',taskKind:'review',clipTitle:'โครงการตัวอย่าง',
    responsibilityActorId:actor,queueAt:'2026-11-28T03:00:00Z',originalDueOn:'2026-12-02',revisedDueOn:null,
    submissionId:revision,previousSubmissionId:null,revision:1,roundId:round,previousRoundId:null,slotId:slot,
  });
  assert.equal(current.calls.filter(call => call.name === 'profile').length, 2);

  const revoked = await hubSourceApi(request('/api/hub/tasks/' + encodeURIComponent('task:revoked')), env, current.deps);
  assert.equal(revoked.status, 404);
  assert.deepEqual(await revoked.json(), { error: 'not_found' });
});

test('Hub detail rejects malformed task IDs before querying the source', async () => {
  for (const path of ['/api/hub/tasks/%2Fescape', '/api/hub/tasks/not%20ascii', '/api/hub/tasks/' + 'a'.repeat(257)]) {
    const { deps, calls } = dependencies();
    const response = await hubSourceApi(request(path), env, deps);
    assert.equal(response.status, 400, path);
    assert.equal(calls.length, 0, path);
  }
});

test('Hub launch stores only actor, exact active task and canonical deep link', async () => {
  let issued;
  const { deps, calls } = dependencies({ deps: {
    async issueLaunch(record) {
      issued = record;
      return { code: 'A'.repeat(43), expiresAt: Date.now() + 60_000 };
    },
  } });
  const id = `workflow:review:${round}:${slot}`;
  const response = await hubSourceApi(request('/api/hub/tasks/' + encodeURIComponent(id) + '/launch', { method: 'POST' }), env, deps);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { url: origin + '/hub/task/launch/' + 'A'.repeat(43) });
  assert.deepEqual(issued, {
    actorId: actor,
    taskId: id,
    href: `/review.html?project=${project}&stage=${stage}&submission=${revision}&artifact=${artifact}`,
  });
  assert(!Object.values(issued).includes(token));
  assert(calls.some(call => call.name === 'workflow_detail'));
});

test('Hub launch opens authorized native completed detail but rejects a non-empty request body', async () => {
  const issued = [];
  const { deps } = dependencies({ deps: { issueLaunch(record) {
    issued.push(record);
    return { code: 'B'.repeat(43), expiresAt: Date.now() + 60_000 };
  } } });
  const completed = await hubSourceApi(request('/api/hub/tasks/' + encodeURIComponent('work:completed') + '/launch', { method: 'POST' }), env, deps);
  assert.equal(completed.status, 200);
  assert.deepEqual(issued, [{ actorId: actor, taskId: 'work:completed', href: '/?task=work%3Acompleted&view=completed' }]);
  const body = await hubSourceApi(request('/api/hub/tasks/' + encodeURIComponent('task:current') + '/launch', { method: 'POST', body: '{}' }), env, deps);
  assert.equal(body.status, 400);
  assert.equal(issued.length, 1);
});

test('Hub launch authenticates a missing or rejected bearer without reading its unknown-length body', async () => {
  const path = '/api/hub/tasks/' + encodeURIComponent('task:current') + '/launch';
  for (const authorization of ['', 'Bearer rejected.token']) {
    const { deps, calls } = dependencies({ replies: { profile: null } });
    let reads = 0;
    const body = new ReadableStream({ pull(controller) {
      reads++;
      controller.enqueue(Uint8Array.of(1));
      controller.close();
    } }, { highWaterMark: 0 });
    const input = request(path, { method: 'POST', authorization, body });
    assert.equal(input.headers.has('content-length'), false);
    const response = await hubSourceApi(input, env, deps);
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: 'sign_in_required' });
    assert.equal(input.bodyUsed, false);
    assert.equal(reads, 0);
    assert.deepEqual(calls.map(call => call.name), authorization ? ['profile'] : []);
  }
});

test('an authorized launch cancels an unknown-length stream at the first non-empty chunk', async () => {
  let reads = 0;
  let canceled = false;
  const body = new ReadableStream({
    pull(controller) {
      reads++;
      if (reads === 1) controller.enqueue(new Uint8Array(0));
      else if (reads === 2) controller.enqueue(Uint8Array.of(1));
      else controller.close();
    },
    cancel() { canceled = true; },
  }, { highWaterMark: 0 });
  const { deps, calls } = dependencies();
  const response = await hubSourceApi(request('/api/hub/tasks/' + encodeURIComponent('task:current') + '/launch',
    { method: 'POST', body }), env, deps);
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'invalid_request' });
  assert.equal(reads, 2);
  assert.equal(canceled, true);
  assert.deepEqual(calls.map(call => call.name), ['profile']);
});

test('an authorized launch accepts an empty unknown-length stream', async () => {
  const { deps } = dependencies({ deps: {
    issueLaunch() { return { code: 'C'.repeat(43), expiresAt: Date.now() + 60_000 }; },
  } });
  const body = new ReadableStream({ start(controller) { controller.close(); } });
  const response = await hubSourceApi(request('/api/hub/tasks/' + encodeURIComponent('task:current') + '/launch',
    { method: 'POST', body }), env, deps);
  assert.equal(response.status, 200);
});

test('Hub launch rejects a stale review list after the latest detail reassigns the slot', async () => {
  let issued = 0;
  const stale = dependencies({
    replies: { workflow_detail: {
      id: project, status: 'active', capabilities: { plan: true },
      plan: { stages: [{ id: stage, review_video: true, assignee_id: actor }] },
      runtime: { stages: [{ id: stage, status: 'review',
        rounds: [{ id: round, revision_id: revision, status: 'pending',
          slots: [{ id: slot, reviewer_id: otherActor, status: 'pending' }] }],
        submissions: [{ id: revision, review_artifact_id: artifact, artifact_ids: [artifact] }],
      }], extensions: [] },
    } },
    deps: { issueLaunch() { issued++; } },
  });
  const id = `workflow:review:${round}:${slot}`;
  const response = await hubSourceApi(request('/api/hub/tasks/' + encodeURIComponent(id) + '/launch', { method: 'POST' }), env, stale.deps);
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: 'task_not_active' });
  assert.equal(issued, 0);
});

test('Hub pagination is stable and pages beyond the range are empty with the true total', async () => {
  const many = Array.from({ length: 22 }, (_, index) => ({
    ...native[0], id: `task:${String(index).padStart(2, '0')}`, title: `งาน ${index}`,
    assigned_at: `2026-11-28T${String(index).padStart(2, '0')}:00:00Z`,
  }));
  const { deps } = dependencies({ replies: { tasks: { tasks: many }, workflow_list: emptyWorkflowReply } });
  const second = await hubSourceApi(request('/api/hub/tasks?view=active&page=2'), env, deps);
  const secondBody = await second.json();
  assert.equal(secondBody.pageSize, 20);
  assert.equal(secondBody.total, 22);
  assert.equal(secondBody.items.length, 2);
  assert.equal(secondBody.hasMore, false);
  const beyond = await hubSourceApi(request('/api/hub/tasks?view=active&page=3'), env, deps);
  const beyondBody = await beyond.json();
  assert.equal(beyondBody.total, 22);
  assert.deepEqual(beyondBody.items, []);
});

test('Hub projection deduplicates identical source rows and rejects conflicting exact IDs', async () => {
  const identical = dependencies({ replies: {
    tasks: { tasks: [native[0], structuredClone(native[0])] },
    workflow_list: emptyWorkflowReply,
  } });
  const accepted = await hubSourceApi(request('/api/hub/tasks?view=active&page=1'), env, identical.deps);
  assert.equal(accepted.status, 200);
  assert.equal((await accepted.json()).total, 1);

  const conflicting = dependencies({ replies: {
    tasks: { tasks: [native[0], { ...native[0], title: 'อีกชื่อหนึ่ง' }] },
    workflow_list: emptyWorkflowReply,
  } });
  const rejected = await hubSourceApi(request('/api/hub/tasks?view=active&page=1'), env, conflicting.deps);
  assert.equal(rejected.status, 503);
  assert.deepEqual(await rejected.json(), { error: 'source_conflict' });
});

test('Hub page keeps all twenty valid Thai descriptors inside the 64 KiB envelope', async () => {
  const tasks = Array.from({ length: 20 }, (_, index) => ({
    ...native[0], id: `task:thai-${index}`, title: 'ช'.repeat(240), description: 'ก'.repeat(2048),
  }));
  const { deps } = dependencies({ replies: { tasks: { tasks }, workflow_list: emptyWorkflowReply } });
  const response = await hubSourceApi(request('/api/hub/tasks?view=active&page=1'), env, deps);
  assert.equal(response.status, 200);
  const bytes = new Uint8Array(await response.clone().arrayBuffer());
  assert(bytes.byteLength <= 64 * 1024);
  const page = await response.json();
  assert.equal(page.items.length, 20);
  assert.equal(page.total, 20);
  assert(page.items.every(item => item.description.length > 0));
});

test('Hub page budgets JSON-escaped text without dropping a valid task page', async () => {
  const tasks = Array.from({ length: 20 }, (_, index) => ({
    ...native[0], id: `task:quoted-${index}`, description: '"'.repeat(1600),
  }));
  const { deps } = dependencies({ replies: { tasks: { tasks }, workflow_list: emptyWorkflowReply } });
  const response = await hubSourceApi(request('/api/hub/tasks?view=active&page=1'), env, deps);
  assert.equal(response.status, 200);
  assert((await response.clone().arrayBuffer()).byteLength <= 64 * 1024);
  const page = await response.json();
  assert.equal(page.items.length, 20);
  assert.equal(page.total, 20);
});

test('Hub native tasks stay available when the actor has no Workflow tab', async () => {
  const forbidden = Object.assign(new Error('planner_tab_forbidden'), { status: 403 });
  const { deps, calls } = dependencies({ replies: {
    profile: { user_id: actor, planner_tabs: [] },
    workflow_list: forbidden,
  } });
  const listed = await hubSourceApi(request('/api/hub/tasks?view=active&page=1'), env, deps);
  assert.equal(listed.status, 200);
  assert.deepEqual((await listed.json()).items.map(item => item.id), ['task:current']);
  const detail = await hubSourceApi(request('/api/hub/tasks/' + encodeURIComponent('task:current')), env, deps);
  assert.equal(detail.status, 200);
  assert(!calls.some(call => call.name === 'workflow_list'));
});

test('Hub routes reject bad auth and query input before source reads', async () => {
  for (const [path, options, expected] of [
    ['/api/hub/tasks?view=active&page=1', { authorization: '' }, 401],
    ['/api/hub/tasks?view=other&page=1', {}, 400],
    ['/api/hub/tasks?view=active&page=0', {}, 400],
    ['/api/hub/tasks?view=active&page=01', {}, 400],
  ]) {
    const { deps, calls } = dependencies();
    const response = await hubSourceApi(request(path, options), env, deps);
    assert.equal(response.status, expected, path);
    assert.equal(calls.length, 0, path);
  }
});

test('Hub API fails closed outside the explicit Local UAT gate and maps source outages to 503', async () => {
  const { deps, calls } = dependencies();
  assert.equal((await hubSourceApi(request('/api/hub/tasks?view=active&page=1'), { ...env, HUB_SOURCE_API_ENABLED: 'false' }, deps)).status, 404);
  assert.equal(calls.length, 0);
  const outage = Object.assign(new Error('private database detail'), { status: 502 });
  const failed = dependencies({ replies: { profile: outage } });
  const response = await hubSourceApi(request('/api/hub/tasks?view=active&page=1'), env, failed.deps);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: 'source_unavailable' });
});
