const nativeSources = new Set(['general', 'work', 'clip', 'personal']);
const idPattern = /^[A-Za-z0-9:._-]{1,256}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const timestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const pageSize = 20;
const responseLimit = 64 * 1024;
const encoder = new TextEncoder();

class HubSourceError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
  }
}

const fail = (status, code) => { throw new HubSourceError(status, code); };

function json(value, status = 200) {
  return Response.json(value, { status, headers: {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
    'x-content-type-options': 'nosniff',
  } });
}

function boundedText(value, maximum) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') fail(503, 'source_invalid_response');
  const clean = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim();
  if (encoder.encode(clean).byteLength <= maximum) return clean;
  let result = '';
  for (const character of clean) {
    if (encoder.encode(result + character).byteLength > maximum) break;
    result += character;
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

function workflowDescriptor(task) {
  if (!task || typeof task !== 'object' || Array.isArray(task)) fail(503, 'source_invalid_response');
  const project = requiredUuid(task.project_id);
  const stage = requiredUuid(task.stage_id);
  let id;
  let source;
  if (task.kind === 'work') {
    id = `workflow:work:${project}:${stage}`;
    source = 'workflow_work';
  } else if (task.kind === 'review') {
    id = `workflow:review:${requiredUuid(task.round_id)}:${requiredUuid(task.slot_id)}`;
    source = 'workflow_review';
  } else if (task.kind === 'extension') {
    id = `workflow:extension:${requiredUuid(task.extension_id ?? task.id)}`;
    source = 'workflow_extension';
  } else {
    fail(503, 'source_invalid_response');
  }
  return {
    id: requiredId(id),
    source,
    title: boundedText(task.title, 240) || fail(503, 'source_invalid_response'),
    description: boundedText(task.brief ?? task.deliverable ?? '', 2048) ?? '',
    assignedBy: null,
    assignedAt: nullableTimestamp(task.available_at),
    dueAt: null,
    plannedOn: nullableDate(task.due_on),
    done: false,
    myChecked: null,
    myCheckedAt: null,
    status: 'active',
    completedAt: null,
    canReopen: false,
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

async function workflowTasks(rpc, token) {
  const tasks = [];
  let after;
  for (let page = 0; page < 100; page++) {
    const response = await rpc(token, 'workflow_list', { ...(after ? { after_project: after } : {}), page_size: 50 });
    if (!response || !Array.isArray(response.projects) || !Array.isArray(response.tasks) ||
        !Array.isArray(response.notifications)) fail(503, 'source_invalid_response');
    tasks.push(...response.tasks);
    if (response.has_more !== true) return tasks;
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

async function list(rpc, token, view, page) {
  const native = await currentNative(rpc, token);
  let items;
  if (view === 'active') {
    const current = native.filter(task => !(task.my_checked ?? task.done)).map(task => nativeDescriptor(task, 'active'));
    items = unique([...current, ...(await workflowTasks(rpc, token)).map(workflowDescriptor)]);
  } else {
    const history = new Map((await completedHistory(rpc, token)).map(task => [requiredId(task.id), task]));
    items = unique(native.filter(task => task.my_checked ?? task.done)
      .map(task => nativeDescriptor(task, 'completed', history.get(task.id))));
  }
  sort(items, view);
  const offset = (page - 1) * pageSize;
  const envelope = {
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

async function detail(rpc, token, id) {
  const native = await currentNative(rpc, token);
  const nativeTask = native.find(task => task?.id === id);
  if (nativeTask) {
    const completed = nativeTask.my_checked ?? nativeTask.done;
    if (!completed) return nativeDescriptor(nativeTask, 'active');
    const history = new Map((await completedHistory(rpc, token)).map(task => [requiredId(task.id), task]));
    return nativeDescriptor(nativeTask, 'completed', history.get(id));
  }
  if (id.startsWith('workflow:')) {
    const task = unique((await workflowTasks(rpc, token)).map(workflowDescriptor)).find(item => item.id === id);
    if (task) return task;
  }
  fail(404, 'not_found');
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
  return pathname === '/api/hub/tasks' || pathname.startsWith('/api/hub/tasks/');
}

export async function hubSourceApi(request, env, deps) {
  try {
    if (env.APP_ENV !== 'UAT' || env.HUB_SOURCE_API_ENABLED !== 'true') fail(404, 'not_found');
    const url = new URL(request.url);
    if (!isHubSourceApi(url.pathname)) fail(404, 'not_found');
    if (request.method !== 'GET') fail(404, 'not_found');
    let operation;
    if (url.pathname === '/api/hub/tasks') {
      const view = url.searchParams.get('view');
      const inputPage = url.searchParams.get('page');
      if (!['active', 'completed'].includes(view) || !/^[1-9]\d*$/.test(inputPage ?? '') || Number(inputPage) > 2147483647) {
        fail(400, 'invalid_request');
      }
      operation = { kind: 'list', view, page: Number(inputPage) };
    } else {
      if (url.search) fail(400, 'invalid_request');
      const encoded = url.pathname.slice('/api/hub/tasks/'.length);
      let decoded;
      try { decoded = decodeURIComponent(encoded); } catch { fail(400, 'invalid_request'); }
      operation = { kind: 'detail', id: requestedId(decoded) };
    }
    const token = bearer(request);
    const profile = await deps.rpc(token, 'profile');
    if (!profile || !uuidPattern.test(profile.user_id ?? '')) fail(401, 'sign_in_required');
    return json(operation.kind === 'list'
      ? await list(deps.rpc, token, operation.view, operation.page)
      : await detail(deps.rpc, token, operation.id));
  } catch (error) {
    const failure = safeError(error);
    return json({ error: failure.message }, failure.status);
  }
}

export const HUB_SOURCE_PAGE_SIZE = pageSize;
