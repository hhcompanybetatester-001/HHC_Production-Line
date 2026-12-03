const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const secretPattern = /^[A-Za-z0-9]{32,}$/;
const destination = 'http://127.0.0.1:8768/?view=hold-tasks';

export function holdBridgeEnabled(env, url) {
  return env.APP_ENV === 'UAT' && ['127.0.0.1', 'localhost'].includes(url.hostname)
    && url.port === '8787' && secretPattern.test(env.HHC_HOLD_BRIDGE_SECRET || '');
}

export async function inventoryHoldInbox(env, profile, fetcher = fetch) {
  if (!uuid.test(profile?.user_id || '')) return { tasks: [] };
  const res = await fetcher('http://127.0.0.1:8768/api/hold-bridge', {
    method: 'GET', redirect: 'error', signal: AbortSignal.timeout(3000),
    headers: { Authorization: 'Bearer ' + env.HHC_HOLD_BRIDGE_SECRET, 'X-Hold-Profile': profile.user_id },
  });
  if (!res.ok) throw new Error('inventory_hold_bridge_unavailable');
  const { tasks } = await res.json();
  if (!Array.isArray(tasks)) throw new Error('inventory_hold_bridge_invalid_response');
  return { tasks: tasks.slice(0, 50).filter(t => /^HLD-[A-F0-9]{12}$/.test(t?.id || '')
    && /^[A-Z0-9_-]{1,40}$/.test(t?.warehouse || '') && Number.isFinite(Date.parse(t?.created || '')))
    .map(t => ({ id: t.id, warehouse: t.warehouse, created: t.created, destination })) };
}
