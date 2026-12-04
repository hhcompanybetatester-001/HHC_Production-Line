import { syntheticLocalMarker } from './synthetic-local-context.mjs';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const mutationRoutes = new Set([
  'PUT /api/planner', 'POST /api/planner/restore',
  'POST /api/tasks', 'POST /api/tasks/personal', 'PUT /api/tasks/plan',
  'POST /api/tasks/complete', 'POST /api/tasks/check', 'PUT /api/tasks/status',
  'POST /api/admin/users', 'PUT /api/admin/users', 'PUT /api/admin/users/bulk',
  'POST /api/admin/users/password-reset', 'POST /api/admin/team-groups',
  'PUT /api/admin/team-groups', 'DELETE /api/admin/team-groups',
]);

// This is NOT JWT verification. Call only after Supabase has authenticated the
// token through profile or a successfully authorized mutation/revocation RPC.
export function verifiedSyncIdentity(token, expectedUser) {
  try {
    const part = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const claims = JSON.parse(atob(part));
    if (!uuid.test(claims.sub || '') || !uuid.test(claims.session_id || '') ||
        !Number.isSafeInteger(claims.exp) || claims.exp <= Date.now() / 1000 ||
        (expectedUser !== undefined && claims.sub !== expectedUser)) return null;
    return { userId: claims.sub, sessionId: claims.session_id, expiresAt: claims.exp };
  } catch { return null; }
}

export function syncHub(env) {
  if (!env.PLANNER_SYNC || env.APP_MODULES !== 'planner' || !['UAT', 'PROD'].includes(env.APP_ENV)) return null;
  return env.PLANNER_SYNC.getByName('hamhang:' + env.APP_ENV + ':' + new URL(env.SUPABASE_URL).hostname);
}

export function needsSyncNotice(request, url) {
  return mutationRoutes.has(request.method + ' ' + url.pathname);
}

export async function bestEffortSync(env, ctx, action) {
  // This local SSO fixture uses polling and does not own detached DO work.
  if (env?.PL_SYNTHETIC_LOCAL !== undefined || syntheticLocalMarker(env)) return;
  const pending = Promise.resolve().then(() => {
    const hub = syncHub(env);
    return hub ? action(hub) : undefined;
  }).catch(() => {
    // The committed save remains successful; the guarded polling fallback recovers.
    console.warn('Hamhang live update unavailable; polling fallback remains active');
  });
  if (ctx?.waitUntil) ctx.waitUntil(pending);
  else await pending;
}

export async function notifyCommittedMutation({ path, method, data }, env, ctx, token) {
  await bestEffortSync(env, ctx, async hub => {
    const identity = verifiedSyncIdentity(token);
    if (!identity) return;
    if (path.startsWith('/api/planner') || path === '/api/tasks/status') return hub.invalidate({ areas: ['planner', 'tasks'] });
    if (path.startsWith('/api/tasks')) {
      const userId = path === '/api/tasks' ? data.assignee_id : identity.userId;
      if (uuid.test(userId || '')) return hub.invalidate({ areas: ['tasks'], userIds: [userId] });
      return;
    }
    const targets = path === '/api/admin/users/bulk' ? data.target_ids :
      (path === '/api/admin/users' && method === 'PUT') || path === '/api/admin/users/password-reset'
        ? [data.target_id] : [];
    if (targets?.length && targets.every(id => uuid.test(id || ''))) await hub.disconnect({ userIds: targets });
    // Password resets do not change shared planner data.
    if (path !== '/api/admin/users/password-reset') await hub.invalidate({ areas: ['planner', 'tasks'] });
  });
}

export async function notifyReviewCommitted(env, ctx, scopeId, cursor, version) {
  if (!uuid.test(scopeId || '') || !Number.isSafeInteger(cursor) || cursor < 0 || !Number.isSafeInteger(version) || version < 0) return;
  await bestEffortSync(env, ctx, hub => hub.invalidateReview({ scopeId, cursor, version }));
}

