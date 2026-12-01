const maximumBatch = 100;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const cleanupToken = Deno.env.get('REVIEW_CLEANUP_TOKEN') ?? '';

function configuredSecret(): string {
  const keySet = Deno.env.get('SUPABASE_SECRET_KEYS');
  if (keySet) {
    try {
      const selected = JSON.parse(keySet)?.default;
      if (typeof selected === 'string' && selected.startsWith('sb_secret_') && selected.length >= 16) return selected;
    } catch { return ''; }
  }
  return Deno.env.get('SUPABASE_SECRET_KEY') ?? Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
}

function configuredDomain(): URL | null {
  try {
    const value = new URL(Deno.env.get('SUPABASE_URL') ?? '');
    return ['https:', 'http:'].includes(value.protocol) && !value.username && !value.password ? value : null;
  } catch { return null; }
}

function reply(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
}

function candidate(value: unknown): value is { id: string; path: string; state: string; cleanup_attempts: number } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return typeof item.id === 'string' && uuid.test(item.id) && typeof item.path === 'string' &&
    item.path.endsWith('/' + item.id) && item.path.split('/').length === 2 &&
    item.path.split('/').every(part => uuid.test(part)) && item.state === 'abandoned' &&
    Number.isSafeInteger(item.cleanup_attempts) && Number(item.cleanup_attempts) >= 1;
}

Deno.serve(async request => {
  if (request.method !== 'POST') return reply({ error: 'method_not_allowed' }, 405);
  if (!/^[a-f0-9]{64}$/.test(cleanupToken) || request.headers.get('authorization') !== 'Bearer ' + cleanupToken) {
    return reply({ error: 'forbidden' }, 403);
  }
  const domain = configuredDomain();
  const secretKey = configuredSecret();
  if (!domain || (secretKey.startsWith('sb_secret_') ? secretKey.length < 16 : secretKey.length < 24)) {
    return reply({ error: 'cleanup_unavailable' }, 503);
  }

  const headers = new Headers({ apikey: secretKey, 'content-type': 'application/json' });
  if (!secretKey.startsWith('sb_secret_')) headers.set('authorization', 'Bearer ' + secretKey);
  const call = (path: string, init: RequestInit = {}) => fetch(new URL(path, domain), {
    ...init,
    headers: new Headers({ ...Object.fromEntries(headers), ...Object.fromEntries(new Headers(init.headers)) }),
    redirect: 'error',
  });

  try {
    const selection = await call('/rest/v1/rpc/uat_review_cleanup_candidates', {
      method: 'POST',
      body: JSON.stringify({ batch_size: maximumBatch }),
    });
    if (!selection.ok) return reply({ error: 'cleanup_unavailable' }, 503);
    const candidates = await selection.json().catch(() => null);
    if (!Array.isArray(candidates) || candidates.length > maximumBatch || candidates.some(item => !candidate(item))) {
      return reply({ error: 'cleanup_invalid_response' }, 502);
    }

    let deleted = 0;
    let failed = 0;
    for (const item of candidates) {
      const objectPath = item.path.split('/').map(encodeURIComponent).join('/');
      const removal = await call('/storage/v1/object/uat-review-attachments/' + objectPath, { method: 'DELETE' });
      await removal.body?.cancel();
      const succeeded = removal.ok || removal.status === 404;
      const failureCode = succeeded ? null : 'storage_' + String(removal.status).slice(0, 3);
      const marked = await call('/rest/v1/rpc/uat_review_cleanup_mark', {
        method: 'POST',
        body: JSON.stringify({ target_attachment: item.id, deletion_succeeded: succeeded, cleanup_failure_code: failureCode }),
      });
      await marked.body?.cancel();
      if (succeeded && marked.ok) deleted += 1;
      else failed += 1;
    }
    return reply({ selected: candidates.length, deleted, failed, remaining: candidates.length === maximumBatch || failed > 0 }, failed ? 503 : 200);
  } catch {
    return reply({ error: 'cleanup_unavailable' }, 503);
  }
});
