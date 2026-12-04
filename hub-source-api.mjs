const nativeSources = new Set(['general', 'work', 'clip', 'personal']);
const idPattern = /^[A-Za-z0-9:._-]{1,256}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const timestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const pageSize = 20;
const responseLimit = 64 * 1024;
const encoder = new TextEncoder();
const workflowContractVersion = 'production_tasks_v2';

class HubSourceError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
  }
}

const fail = (status, code) => { throw new HubSourceError(status, code); };

function json(value, status = 200, headers = {}) {
  return Response.json(value, { status, headers: {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
    'x-content-type-options': 'nosniff',
    ...headers,
  } });
}

function boundedText(value, maximum) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') fail(503, 'source_invalid_response');
  const clean = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim();
  const escaped = text => encoder.encode(JSON.stringify(text).slice(1, -1)).byteLength;
  if (escaped(clean) <= maximum) return clean;
  let result = '';
  let used = 0;
  for (const character of clean) {
    const cost = escaped(character);
    if (used + cost > maximum) break;
    result += character;
    used += cost;
  }
  return result;
}

function requiredId(value) {
  if (typeof value !== 'string' || !idPattern.test(value)) fail(503, 'source_invalid_response');
  return value;
}

function requestedId(value) {
  if (typeof value !== 'string' || !idPattern.test(value)) fail(400, 'invalid_request');
  return value;
}

function requiredUuid(value) {
  if (typeof value !== 'string' || !uuidPattern.test(value)) fail(503, 'source_invalid_response');
  return value.toLowerCase();
}

function nullableTimestamp(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || !timestampPattern.test(value) || !Number.isFinite(Date.parse(value))) {
    fail(503, 'source_invalid_response');
  }
  return value;
}

function nullableDate(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || !datePattern.test(value) || !Number.isFinite(Date.parse(value + 'T00:00:00Z'))) {
    fail(503, 'source_invalid_response');
  }
  return value;
}

function nullableBoolean(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'boolean') fail(503, 'source_invalid_response');
  return value;
}

function requiredPositiveInteger(value) {
  if (!Number.isSafeInteger(value) || value < 1) fail(503, 'source_invalid_response');
  return value;
}

function nullableUuid(value) {
  return value === null || value === undefined ? null : requiredUuid(value);
}

function nullableRevision(value) {
  if (value === null || value === undefined) return null;
  return requiredPositiveInteger(value);
}

function nullableStageType(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(value)) fail(503, 'source_invalid_response');
  return value;
}

function nativeDescriptor(task, status, history) {
  if (!task || typeof task !== 'object' || Array.isArray(task) || !nativeSources.has(task.source)) {
    fail(503, 'source_invalid_response');
  }
  const done = task.done === true;
  const myChecked = nullableBoolean(task.my_checked);
  return {
    id: requiredId(task.id),
    source: task.source,
    title: boundedText(task.title, 240) || fail(503, 'source_invalid_response'),
    description: boundedText(task.description ?? '', 2048) ?? '',
    assignedBy: boundedText(task.assigned_by, 160),
    assignedAt: nullableTimestamp(task.assigned_at),
    dueAt: nullableTimestamp(task.due_at),
    plannedOn: nullableDate(task.planned_on),
    done,
    myChecked,
    myCheckedAt: nullableTimestamp(task.my_checked_at),
    status,
    completedAt: status === 'completed' ? nullableTimestamp(history?.completed_at ?? task.my_checked_at) : null,
    canReopen: status === 'completed' && history?.can_reopen === true,
  };
}

function workflowDescriptor(task, status = 'active', stageTitleMode = false) {
  if (!task || typeof task !== 'object' || Array.isArray(task)) fail(503, 'source_invalid_response');
  const project = requiredUuid(task.project_id);
  const stage = requiredUuid(task.stage_id);
  const submission = nullableUuid(task.submission_id ?? task.revision_id);
  let id;
  let source;
  let action;
  if (task.kind === 'work') {
    id = status === 'completed'
      ? `workflow:work:${project}:${stage}:${submission || fail(503, 'source_invalid_response')}`
      : `workflow:work:${project}:${stage}`;
    source = 'workflow_work';
    action = 'ส่งงาน';
  } else if (task.kind === 'review') {
    id = `workflow:review:${requiredUuid(task.round_id)}:${requiredUuid(task.slot_id)}`;
    source = 'workflow_review';
    action = 'ตรวจงาน';
  } else if (task.kind === 'extension') {
    id = `workflow:extension:${requiredUuid(task.extension_id ?? task.id)}`;
    source = 'workflow_extension';
    action = 'พิจารณาขอเลื่อนส่ง';
  } else {
    fail(503, 'source_invalid_response');
  }
  const queueAt = nullableTimestamp(task.queue_at ?? task.available_at);
  const originalDueOn = nullableDate(task.original_due_on ?? task.due_on);
  const revisedDueOn = nullableDate(task.revised_due_on);
  const completedAt = status === 'completed' ? nullableTimestamp(task.completed_at) : null;
  const legacyTitle = boundedText(action + ' · ' + task.title, 240) || fail(503, 'source_invalid_response');
  const titleLimit = encoder.encode(JSON.stringify(legacyTitle).slice(1, -1)).byteLength;
  return {
    id: requiredId(id),
    source,
    title: stageTitleMode ? (typeof task.title === 'string' ? boundedText(task.title, titleLimit) : null) : legacyTitle,
    description: boundedText([task.clip_title, task.brief ?? task.deliverable].filter(Boolean).join(' — '), 2048) ?? '',
    assignedBy: null,
    assignedAt: queueAt,
    dueAt: null,
    plannedOn: revisedDueOn ?? originalDueOn,
    done: status === 'completed',
    myChecked: null,
    myCheckedAt: null,
    status,
    completedAt,
    canReopen: false,
    sourceVersion: requiredPositiveInteger(task.project_version),
    projectId: project,
    stageId: stage,
    stageType: nullableStageType(task.stage_type),
    taskKind: task.kind,
    clipTitle: boundedText(task.clip_title, 240) || fail(503, 'source_invalid_response'),
    responsibilityActorId: requiredUuid(task.responsibility_actor_id),
    queueAt,
    originalDueOn,
    revisedDueOn,
    submissionId: submission,
    previousSubmissionId: nullableUuid(task.previous_submission_id),
    revision: nullableRevision(task.revision),
    roundId: nullableUuid(task.round_id),
    previousRoundId: nullableUuid(task.previous_round_id),
    slotId: nullableUuid(task.slot_id),
  };
}

async function currentNative(rpc, token) {
  const result = await rpc(token, 'tasks');
  if (!result || !Array.isArray(result.tasks)) fail(503, 'source_invalid_response');
  const rows = new Map();
  for (const task of result.tasks) {
    const id = requiredId(task?.id);
    const fingerprint = JSON.stringify(task);
    const existing = rows.get(id);
    if (existing && existing.fingerprint !== fingerprint) fail(503, 'source_conflict');
    if (!existing) rows.set(id, { task, fingerprint });
  }
  return [...rows.values()].map(row => row.task);
}

async function completedHistory(rpc, token) {
  const result = [];
  for (let page = 1; page <= 100; page++) {
    const response = await rpc(token, 'tasks_completed', { requested_page: page });
    if (!response || !Array.isArray(response.tasks) || !Number.isSafeInteger(response.total) || response.total < 0 ||
        !Number.isSafeInteger(response.page_size) || response.page_size < 1 || response.page_size > 50) {
      fail(503, 'source_invalid_response');
    }
    result.push(...response.tasks);
    if (result.length >= response.total || response.tasks.length === 0) return result;
  }
  fail(503, 'source_too_large');
}

function legacyWorkflowTask(task, project, actorId) {
  if (!project || typeof project !== 'object' || Array.isArray(project)) fail(503, 'source_invalid_response');
  return {
    ...task,
    stage_type: null,
    clip_title: project.title,
    project_version: project.version,
    responsibility_actor_id: requiredUuid(actorId),
    queue_at: task.available_at ?? null,
    original_due_on: task.due_on ?? null,
    revised_due_on: null,
    submission_id: task.revision_id ?? null,
    revision: null,
    previous_submission_id: null,
    previous_round_id: null,
    completed_at: null,
  };
}

async function workflowTasks(rpc, token, view, actorId) {
  const tasks = new Map();
  let after;
  for (let page = 0; page < 100; page++) {
    const response = await rpc(token, 'workflow_list', {
      ...(after ? { after_project: after } : {}), page_size: 50,
    });
    const contract = response?.production_tasks_v2;
    if (!response || !Array.isArray(response.projects) || !Array.isArray(response.tasks) ||
        !Array.isArray(response.notifications) || contract?.contract_version !== workflowContractVersion ||
        !Array.isArray(contract.active) || !Array.isArray(contract.completed)) fail(503, 'source_invalid_response');
    if (view === 'active') {
      const projects = new Map(response.projects.map(project => [requiredUuid(project?.id), project]));
      for (const task of response.tasks) {
        const legacy = legacyWorkflowTask(task, projects.get(requiredUuid(task?.project_id)), actorId);
        const id = workflowDescriptor(legacy, view).id;
        const existing = tasks.get(id);
        if (existing && JSON.stringify(existing) !== JSON.stringify(legacy)) fail(503, 'source_conflict');
        if (!existing) tasks.set(id, legacy);
      }
    }
    for (const task of contract[view]) {
      const id = workflowDescriptor(task, view).id;
      tasks.set(id, task);
    }
    if (response.has_more !== true) return [...tasks.values()];
    after = requiredUuid(response.next_cursor);
  }
  fail(503, 'source_too_large');
}

function unique(items) {
  const result = new Map();
  for (const item of items) {
    const key = item.id;
    const existing = result.get(key);
    if (existing && JSON.stringify(existing) !== JSON.stringify(item)) fail(503, 'source_conflict');
    if (!existing) result.set(key, item);
  }
  return [...result.values()];
}

function sort(items, view) {
  return items.sort((left, right) => {
    if (view === 'completed') {
      const byCompletion = (right.completedAt ?? '').localeCompare(left.completedAt ?? '');
      if (byCompletion) return byCompletion;
    } else {
      const leftSchedule = left.plannedOn ?? left.dueAt ?? left.assignedAt ?? '9999-12-31';
      const rightSchedule = right.plannedOn ?? right.dueAt ?? right.assignedAt ?? '9999-12-31';
      const bySchedule = leftSchedule.localeCompare(rightSchedule);
      if (bySchedule) return bySchedule;
      const byAssigned = (left.assignedAt ?? '').localeCompare(right.assignedAt ?? '');
      if (byAssigned) return byAssigned;
    }
    return (left.source + '\0' + left.id).localeCompare(right.source + '\0' + right.id);
  });
}

async function list(rpc, token, view, page, workflowEnabled, actorId, stageTitleMode = false) {
  const native = await currentNative(rpc, token);
  let items;
  if (view === 'active') {
    const current = native.filter(task => !(task.my_checked ?? task.done)).map(task => nativeDescriptor(task, 'active'));
    const workflows = workflowEnabled ? (await workflowTasks(rpc, token, 'active', actorId)).map(task => workflowDescriptor(task, 'active', stageTitleMode)) : [];
    items = unique([...current, ...workflows]);
  } else {
    const history = new Map((await completedHistory(rpc, token)).map(task => [requiredId(task.id), task]));
    const workflows = workflowEnabled ? (await workflowTasks(rpc, token, 'completed', actorId)).map(task => workflowDescriptor(task, 'completed', stageTitleMode)) : [];
    items = unique([...workflows, ...native.filter(task => task.my_checked ?? task.done)
      .map(task => nativeDescriptor(task, 'completed', history.get(task.id)))]);
  }
  sort(items, view);
  const offset = (page - 1) * pageSize;
  const envelope = {
    contractVersion: workflowContractVersion,
    view,
    page,
    pageSize,
    total: items.length,
    hasMore: offset + pageSize < items.length,
    items: items.slice(offset, offset + pageSize),
  };
  if (encoder.encode(JSON.stringify(envelope)).byteLength > responseLimit) fail(503, 'source_response_too_large');
  return envelope;
}

async function resolvedTask(rpc, token, id, workflowEnabled, actorId, stageTitleMode = false) {
  const native = await currentNative(rpc, token);
  const nativeTask = native.find(task => task?.id === id);
  if (nativeTask) {
    const completed = nativeTask.my_checked ?? nativeTask.done;
    if (!completed) return { descriptor: nativeDescriptor(nativeTask, 'active'), task: nativeTask };
    const history = new Map((await completedHistory(rpc, token)).map(task => [requiredId(task.id), task]));
    return { descriptor: nativeDescriptor(nativeTask, 'completed', history.get(id)), task: nativeTask };
  }
  if (workflowEnabled && id.startsWith('workflow:')) {
    const rows = new Map();
    const views = /^workflow:work:[0-9a-f-]{36}:[0-9a-f-]{36}:[0-9a-f-]{36}$/i.test(id)
      ? ['completed'] : ['active', 'completed'];
    for (const view of views) {
      for (const task of await workflowTasks(rpc, token, view, actorId)) {
        const descriptor = workflowDescriptor(task, view, stageTitleMode);
        const fingerprint = JSON.stringify(task);
        const existing = rows.get(descriptor.id);
        if (existing && (existing.fingerprint !== fingerprint || JSON.stringify(existing.descriptor) !== JSON.stringify(descriptor))) {
          fail(503, 'source_conflict');
        }
        if (!existing) rows.set(descriptor.id, { descriptor, task, fingerprint });
      }
    }
    const found = rows.get(id);
    if (found) return { descriptor: found.descriptor, task: found.task };
  }
  fail(404, 'not_found');
}

async function detail(rpc, token, id, workflowEnabled, actorId, stageTitleMode = false) {
  return { contractVersion: workflowContractVersion, ...(await resolvedTask(rpc, token, id, workflowEnabled, actorId, stageTitleMode)).descriptor };
}

function workflowPageHref(task, id) {
  const query = new URLSearchParams({ project: requiredUuid(task.project_id), stage: requiredUuid(task.stage_id), task: id });
  return '/workflows.html?' + query;
}

async function launchTarget(rpc, token, id, workflowEnabled, actorId) {
  const resolved = await resolvedTask(rpc, token, id, workflowEnabled, actorId);
  if (!id.startsWith('workflow:')) {
    const query = new URLSearchParams({ task: id });
    if (resolved.descriptor.status === 'completed') query.set('view', 'completed');
    return { descriptor: resolved.descriptor, href: '/?' + query };
  }
  if (resolved.descriptor.status === 'completed') {
    return { descriptor: resolved.descriptor, href: workflowPageHref(resolved.task, id) };
  }
  if (resolved.descriptor.status !== 'active') fail(409, 'task_not_active');
  const actor = requiredUuid(actorId);
  const project = requiredUuid(resolved.task.project_id);
  const stageId = requiredUuid(resolved.task.stage_id);
  const workflow = await rpc(token, 'workflow_detail', { target_project: project });
  if (!workflow || requiredUuid(workflow.id) !== project || !Array.isArray(workflow.runtime?.stages) ||
      !Array.isArray(workflow.plan?.stages) || workflow.status !== 'active') fail(503, 'source_invalid_response');
  const stage = workflow.runtime.stages.find(item => item?.id === stageId);
  const config = workflow.plan.stages.find(item => item?.id === stageId);
  if (!stage || !config) fail(409, 'task_not_active');
  if (resolved.descriptor.source === 'workflow_work') {
    if (stage.status !== 'assigned' || config.assignee_id !== actor) fail(409, 'task_not_active');
    return { descriptor: resolved.descriptor, href: workflowPageHref(resolved.task, id) };
  }
  if (resolved.descriptor.source === 'workflow_extension') {
    const extensionId = requiredUuid(resolved.task.extension_id ?? resolved.task.id);
    const extension = workflow.runtime.extensions?.find(item => item?.id === extensionId && item?.stage_id === stageId);
    if (stage.status !== 'assigned' || workflow.capabilities?.plan !== true || extension?.status !== 'pending') {
      fail(409, 'task_not_active');
    }
    return { descriptor: resolved.descriptor, href: workflowPageHref(resolved.task, id) };
  }
  const roundId = requiredUuid(resolved.task.round_id);
  const slotId = requiredUuid(resolved.task.slot_id);
  const revisionId = requiredUuid(resolved.task.submission_id ?? resolved.task.revision_id);
  const round = stage?.rounds?.find(item => item?.id === roundId && item?.revision_id === revisionId);
  const slot = round?.slots?.find(item => item?.id === slotId);
  const submission = stage?.submissions?.find(item => item?.id === revisionId);
  if (stage.status !== 'review' || round?.status !== 'pending' || slot?.status !== 'pending' ||
      slot?.reviewer_id !== actor || !submission) fail(409, 'task_not_active');
  if (config.review_video !== true) {
    return { descriptor: resolved.descriptor, href: workflowPageHref(resolved.task, id) };
  }
  const artifactId = requiredUuid(submission.review_artifact_id);
  if (!Array.isArray(submission.artifact_ids) || !submission.artifact_ids.includes(artifactId)) {
    fail(503, 'source_invalid_response');
  }
  const query = new URLSearchParams({ project, stage: stageId, submission: revisionId, artifact: artifactId });
  return { descriptor: resolved.descriptor, href: '/review.html?' + query };
}

async function requireEmptyBody(request) {
  if (request.body === null) return;
  if (Number(request.headers.get('content-length')) > 64) fail(400, 'invalid_request');
  const reader = request.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      if (value.byteLength) {
        void reader.cancel().catch(() => {});
        fail(400, 'invalid_request');
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function bearer(request) {
  const value = request.headers.get('authorization') ?? '';
  const match = /^Bearer ([A-Za-z0-9_.-]{1,8192})$/.exec(value);
  if (!match) fail(401, 'sign_in_required');
  return match[1];
}

function safeError(error) {
  if (error instanceof HubSourceError) return error;
  if (error?.status === 401) return new HubSourceError(401, 'sign_in_required');
  if (error?.status === 403) return new HubSourceError(403, 'forbidden');
  if (error?.status === 404) return new HubSourceError(404, 'not_found');
  if (error?.status === 409) return new HubSourceError(409, 'source_conflict');
  return new HubSourceError(503, 'source_unavailable');
}

export function isHubSourceApi(pathname) {
  return pathname === '/api/hub/tasks' || pathname.startsWith('/api/hub/tasks/') || pathname === '/api/hub/entry/personal-tasks/launch';
}

export async function resolveHubLaunchTarget(rpc, token, id, { workflowEnabled = false, actorId } = {}) {
  return launchTarget(rpc, token, requestedId(id), workflowEnabled, actorId);
}

export async function hubSourceApi(request, env, deps) {
  try {
    if (!(env.APP_ENV === 'UAT' || (env.APP_ENV === 'PROD' && env.APP_MODULES === 'planner')) ||
        env.HUB_SOURCE_API_ENABLED !== 'true') fail(404, 'not_found');
    const url = new URL(request.url);
    if (!isHubSourceApi(url.pathname)) fail(404, 'not_found');
    let operation;
    if (url.pathname === '/api/hub/entry/personal-tasks/launch') {
      if (request.method !== 'POST' || url.search) fail(404, 'not_found');
      operation = { kind: 'personal-entry' };
    } else if (url.pathname === '/api/hub/tasks') {
      if (request.method !== 'GET') fail(404, 'not_found');
      const view = url.searchParams.get('view');
      const inputPage = url.searchParams.get('page');
      if (!['active', 'completed'].includes(view) || !/^[1-9]\d*$/.test(inputPage ?? '') || Number(inputPage) > 2147483647) {
        fail(400, 'invalid_request');
      }
      operation = { kind: 'list', view, page: Number(inputPage) };
    } else {
      if (url.search) fail(400, 'invalid_request');
      const suffix = url.pathname.slice('/api/hub/tasks/'.length);
      const launch = suffix.endsWith('/launch');
      if (launch ? request.method !== 'POST' : request.method !== 'GET') fail(404, 'not_found');
      const encoded = launch ? suffix.slice(0, -'/launch'.length) : suffix;
      let decoded;
      try { decoded = decodeURIComponent(encoded); } catch { fail(400, 'invalid_request'); }
      operation = { kind: launch ? 'launch' : 'detail', id: requestedId(decoded) };
    }
    const token = bearer(request);
    const profile = await deps.rpc(token, 'profile');
    if (!profile || !uuidPattern.test(profile.user_id ?? '')) fail(401, 'sign_in_required');
    if (operation.kind === 'personal-entry') {
      await requireEmptyBody(request);
      if (typeof deps.issueLaunch !== 'function') fail(503, 'launch_unavailable');
      const launch = await deps.issueLaunch({ actorId: profile.user_id.toLowerCase(), entry: 'personal-tasks', href: '/' });
      if (!launch || !/^[A-Za-z0-9_-]{32,128}$/.test(launch.code ?? '') ||
          !Number.isSafeInteger(launch.expiresAt) || launch.expiresAt <= Date.now() || launch.expiresAt > Date.now() + 60_000) fail(503, 'launch_unavailable');
      return json({ url: new URL('/hub/task/launch/' + launch.code, deps.launchOrigin ?? url.origin).href });
    }
    const workflowEnabled = Array.isArray(profile.planner_tabs) && profile.planner_tabs.includes('w');
    const stageTitleMode = request.headers.get('X-Hamhang-Task-Titles') === 'stage-v1';
    const titleHeaders = stageTitleMode ? { 'X-Hamhang-Task-Titles': 'stage-v1' } : {};
    if (operation.kind === 'list') return json(await list(deps.rpc, token, operation.view, operation.page, workflowEnabled, profile.user_id, stageTitleMode), 200, titleHeaders);
    if (operation.kind === 'detail') return json(await detail(deps.rpc, token, operation.id, workflowEnabled, profile.user_id, stageTitleMode), 200, titleHeaders);
    await requireEmptyBody(request);
    if (typeof deps.issueLaunch !== 'function') fail(503, 'launch_unavailable');
    const target = await launchTarget(deps.rpc, token, operation.id, workflowEnabled, profile.user_id);
    const launch = await deps.issueLaunch({ actorId: profile.user_id.toLowerCase(), taskId: operation.id, href: target.href });
    if (!launch || !/^[A-Za-z0-9_-]{32,128}$/.test(launch.code ?? '') ||
        !Number.isSafeInteger(launch.expiresAt) || launch.expiresAt <= Date.now() || launch.expiresAt > Date.now() + 60_000) {
      fail(503, 'launch_unavailable');
    }
    return json({ url: new URL('/hub/task/launch/' + launch.code, deps.launchOrigin ?? url.origin).href });
  } catch (error) {
    const failure = safeError(error);
    return json({ error: failure.message }, failure.status);
  }
}

export const HUB_SOURCE_PAGE_SIZE = pageSize;
