const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function rational(probe) {
  const numerator = Number(probe?.fps_num);
  const denominator = Number(probe?.fps_den);
  if (!Number.isSafeInteger(numerator) || !Number.isSafeInteger(denominator) || numerator < 1 || denominator < 1) {
    return { numerator: 30, denominator: 1, nominal: 30 };
  }
  return { numerator, denominator, nominal: Math.max(1, Math.round(numerator / denominator)) };
}

export function frameForMilliseconds(milliseconds, probe) {
  const { numerator, denominator } = rational(probe);
  return Math.max(0, Math.floor(Number(milliseconds || 0) * numerator / denominator / 1000 + 1e-3));
}

export function millisecondsForFrame(frame, probe) {
  const { numerator, denominator } = rational(probe);
  return Math.max(0, Math.round(Number(frame || 0) * denominator / numerator * 1000));
}

export function secondsForFrame(frame, probe) {
  const { numerator, denominator } = rational(probe);
  return Math.max(0, Number(frame || 0) * denominator / numerator);
}

function isOutstandingBlocker(comment) {
  return Boolean(comment && !comment.parent_id && comment.blocking && !comment.completed_at && !comment.deleted_at);
}

export function blockingDelta(before, after) {
  return Number(isOutstandingBlocker(after)) - Number(isOutstandingBlocker(before));
}

export function smpteTimecode(frame, probe) {
  const { nominal } = rational(probe);
  const value = Math.max(0, Math.floor(Number(frame || 0)));
  const frames = value % nominal;
  const secondsTotal = Math.floor(value / nominal);
  const seconds = secondsTotal % 60;
  const minutesTotal = Math.floor(secondsTotal / 60);
  const minutes = minutesTotal % 60;
  const hours = Math.floor(minutesTotal / 60);
  return [hours, minutes, seconds, frames].map(value => String(value).padStart(2, '0')).join(':');
}

export function markerPosition(frame, probe) {
  const duration = Number(probe?.duration_ms);
  if (!Number.isFinite(duration) || duration <= 0) return 0;
  return Math.min(100, Math.max(0, Number((millisecondsForFrame(frame, probe) / duration * 100).toFixed(2))));
}

function normalizeRoot(comment) {
  return { ...comment, replies: Array.isArray(comment.replies) ? [...comment.replies] : [], reply_count: Number(comment.reply_count ?? 0) };
}

export function createReviewModel(snapshot) {
  if (!snapshot?.scope || !uuid.test(snapshot.scope.id ?? '') || !Array.isArray(snapshot.roots)) throw new Error('review_snapshot_invalid');
  return {
    scope: snapshot.scope,
    capabilities: { ...(snapshot.capabilities ?? {}) },
    roots: snapshot.roots.map(normalizeRoot),
    selectedId: snapshot.roots[0]?.id ?? null,
    version: Number(snapshot.scope.version ?? 0),
    cursor: Number(snapshot.scope.event_cursor ?? 0),
    hasMoreRoots: snapshot.has_more_roots === true,
    nextRootAfter: snapshot.next_root_after ?? 0,
    unreadCount: Number(snapshot.unread_count ?? 0),
    readCursor: Number(snapshot.read_cursor ?? 0),
    decision: snapshot.decision ?? null,
  };
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]));
  return value;
}

export function createMutationKeyer(makeId = () => crypto.randomUUID()) {
  const pending = new Map();
  const signature = (operation, payload) => `${operation}:${JSON.stringify(stableValue(payload))}`;
  return {
    envelope(operation, payload, version) {
      const key = signature(operation, payload);
      if (!pending.has(key)) pending.set(key, { requestId: makeId(), version: Number(version) });
      return pending.get(key);
    },
    for(operation, payload) {
      const key = signature(operation, payload);
      if (!pending.has(key)) pending.set(key, { requestId: makeId(), version: undefined });
      return pending.get(key).requestId;
    },
    acknowledge(operation, payload) { pending.delete(signature(operation, payload)); },
  };
}

export function commentTypeMatches(comment, type) {
  if (!type || type === 'all') return true;
  const body = String(comment?.body ?? '');
  if (type === 'mention') return /(^|\s)@[\p{L}\p{N}_-]+/u.test(body);
  if (type === 'hashtag') return /(^|\s)#[\p{L}\p{N}_-]+/u.test(body);
  if (type === 'attachment') return Array.isArray(comment?.attachments) && comment.attachments.length > 0;
  if (type === 'annotation') return Boolean(comment?.annotation);
  if (type === 'reaction') return Array.isArray(comment?.reactions) && comment.reactions.some(reaction => Number(reaction?.count) > 0);
  if (type === 'completed') return Boolean(comment?.completed_at);
  if (type === 'open') return !comment?.completed_at;
  return false;
}

export function appendRootPage(model, page) {
  const byId = new Map(model.roots.map(comment => [comment.id, comment]));
  for (const comment of page.roots ?? []) if (!byId.has(comment.id)) byId.set(comment.id, normalizeRoot(comment));
  return {
    ...model,
    roots: [...byId.values()].sort((a, b) => (a.frame_index - b.frame_index) || String(a.created_at).localeCompare(String(b.created_at))),
    hasMoreRoots: page.has_more_roots === true,
    nextRootAfter: page.next_root_after ?? model.nextRootAfter,
  };
}

export function mergeHydratedComments(model, comments, version = model.version, cursor = model.cursor) {
  const roots = model.roots.map(root => ({ ...root, replies: [...(root.replies ?? [])] }));
  const rootIndex = new Map(roots.map((root, index) => [root.id, index]));
  for (const comment of comments ?? []) {
    if (!comment?.parent_id) {
      const index = rootIndex.get(comment.id);
      if (index === undefined) {
        rootIndex.set(comment.id, roots.length);
        roots.push(normalizeRoot(comment));
      } else roots[index] = { ...roots[index], ...comment, replies: comment.replies ?? roots[index].replies };
      continue;
    }
    const index = rootIndex.get(comment.parent_id);
    if (index === undefined) continue;
    const replies = roots[index].replies ?? [];
    const replyIndex = replies.findIndex(reply => reply.id === comment.id);
    roots[index].replies = replyIndex < 0 ? [...replies, comment] : replies.map((reply, offset) => offset === replyIndex ? comment : reply);
    roots[index].reply_count = Math.max(Number(roots[index].reply_count ?? 0), roots[index].replies.length);
  }
  roots.sort((a, b) => (a.frame_index - b.frame_index) || String(a.created_at).localeCompare(String(b.created_at)));
  return { ...model, roots, version: Number(version), cursor: Number(cursor) };
}

export function createGenerationGuard(initialValue) {
  let generation = 0;
  let current = initialValue;
  return {
    begin() {
      const mine = ++generation;
      return { publish(value) { if (mine !== generation) return false; current = value; return true; } };
    },
    value: () => current,
    invalidate: () => { generation++; },
  };
}
