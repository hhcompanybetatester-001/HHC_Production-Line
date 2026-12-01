const domain = Deno.env.get('SUPABASE_URL')!;
const publishableKey = environmentKey('SUPABASE_PUBLISHABLE_KEYS', 'SUPABASE_ANON_KEY');
const serviceKey = environmentKey('SUPABASE_SECRET_KEYS', 'SUPABASE_SERVICE_ROLE_KEY');
const usernameFormat = /^[a-z0-9][a-z0-9._-]{2,49}$/;
const uuidFormat = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const activationFormat = /^HHC-[0-9A-F]{24}$/;
const credentialsEndpoint = '/auth/v1/token?grant_type=password';
const maximumBody = 8192;

function environmentKey(keys: string, fallback: string): string {
  const available = Deno.env.get(keys);
  return (available ? JSON.parse(available).default : undefined) ?? Deno.env.get(fallback) ?? '';
}

function reply(value: unknown, status = 200, retryAfter = 0): Response {
  const headers = new Headers({ 'cache-control': 'no-store' });
  if (retryAfter) headers.set('retry-after', String(retryAfter));
  return Response.json(value, { status, headers });
}

function failure(status: number, error: string): Response {
  return reply({ error }, status);
}

function call(path: string, { data, jwt, privileged = false, method = 'POST' }: {
  data?: unknown;
  jwt?: string;
  privileged?: boolean;
  method?: string;
}): Promise<Response> {
  const key = privileged ? serviceKey : publishableKey;
  const headers = new Headers({ apikey: key, 'content-type': 'application/json' });
  if (jwt) headers.set('authorization', 'Bearer ' + jwt);
  if (privileged && !key.startsWith('sb_secret_')) {
    headers.set('authorization', 'Bearer ' + key);
  }
  return fetch(new URL(path, domain), {
    method, headers, redirect: 'error', body: data === undefined ? undefined : JSON.stringify(data),
  });
}

async function parse(request: Request): Promise<Record<string, unknown> | null> {
  if (Number(request.headers.get('content-length')) > maximumBody || !request.body) return null;
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let content = '';
  let count = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    count += value.length;
    if (count > maximumBody) {
      await reader.cancel();
      return null;
    }
    content += decoder.decode(value, { stream: true });
  }
  try {
    const data = JSON.parse(content + decoder.decode());
    return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

function field(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

async function login(data: Record<string, unknown>): Promise<Response> {
  const username = field(data.username).toLowerCase();
  const password = data.password;
  if (!usernameFormat.test(username) || typeof password !== 'string' || !password || password.length > 256) {
    return failure(401, 'invalid_credentials');
  }
  const mapping = await call('/rest/v1/rpc/uat_username_email', {
    data: { login_username: username }, privileged: true,
  });
  if (!mapping.ok) return failure(502, 'account_unavailable');
  const email = await mapping.json();
  // Use the same authentication path and provider rate limits for unknown aliases.
  const auth = await call(credentialsEndpoint, {
    data: { email: typeof email === 'string' && email ? email : 'unavailable-uat-user@invalid.example', password },
  });
  if (auth.status === 429) return failure(429, 'try_again_later');
  if (auth.status >= 500) return failure(502, 'account_unavailable');
  if (!auth.ok || !email) return failure(401, 'invalid_credentials');
  const { access_token, expires_in } = await auth.json();
  if (typeof access_token !== 'string') return failure(502, 'account_unavailable');
  const member = await call('/rest/v1/rpc/uat_profile', { data: {}, jwt: access_token });
  if (member.status >= 500) return failure(502, 'account_unavailable');
  if (!member.ok) return failure(401, 'invalid_credentials');
  return reply({ access_token, expires_in });
}

async function removeOrphan(id: string) {
  const removal = await call('/auth/v1/admin/users/' + id, { method: 'DELETE', privileged: true });
  if (!removal.ok) console.error('Unable to remove an unregistered Auth account');
}

async function setup(request: Request, data: Record<string, unknown>, complete: boolean): Promise<Response> {
  const workerKey = request.headers.get('x-hamhang-setup-key') ?? '';
  const sourceHash = request.headers.get('x-hamhang-setup-source') ?? '';
  if (!/^[a-f0-9]{64}$/.test(workerKey) || !/^[a-f0-9]{64}$/.test(sourceHash)) {
    return failure(403, 'forbidden');
  }
  const identifier = field(data.identifier).toLowerCase();
  const activation = field(data.activation_code).toUpperCase();
  if (!identifier || identifier.length > 254 || (!identifier.includes('@') && !usernameFormat.test(identifier)) ||
    !activationFormat.test(activation)) return failure(401, 'account_invalid_activation');

  const input: Record<string, unknown> = { login_identifier: identifier, supplied_code: activation };
  if (complete) {
    const password = data.new_password;
    if (typeof password !== 'string' || !password || password.length > 256) {
      return failure(400, 'account_password_policy');
    }
    input.chosen_password = password;
  }
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(workerKey));
  const workerDigest = Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, '0')).join('');
  const admission = await call('/rest/v1/rpc/uat_account_setup_admit_worker', {
    data: {
      login_identifier: identifier, attempt_kind: complete ? 'complete' : 'probe',
      source_hash: sourceHash, worker_digest: workerDigest,
      supplied_code: activation,
    },
    privileged: true,
  });
  if (!admission.ok) return failure(502, 'account_unavailable');
  const retryAfter = await admission.json().catch(() => null);
  if (retryAfter === -1) return failure(403, 'forbidden');
  if (!Number.isInteger(retryAfter) || retryAfter < 0) return failure(502, 'account_unavailable');
  if (retryAfter > 0) return reply({ error: 'try_again_later' }, 429, retryAfter);

  const method = complete ? 'uat_account_setup_finish' : 'uat_account_setup_probe';
  const result = await call('/rest/v1/rpc/' + method, { data: input, privileged: true });
  const body = await result.json().catch(() => null);
  if (result.ok && complete && body?.ok === true) return reply({ ok: true });
  if (result.ok && !complete && body === true) return reply({ setup_required: true });
  if ((result.ok && body === false) || body?.message === 'account_invalid_activation') {
    return failure(401, 'account_invalid_activation');
  }
  if (body?.message === 'account_password_policy') return failure(400, 'account_password_policy');
  if (result.status === 429) return failure(429, 'try_again_later');
  return failure(502, 'account_unavailable');
}

async function create(request: Request, data: Record<string, unknown>): Promise<Response> {
  const authorization = request.headers.get('authorization') || '';
  if (!/^Bearer [\w.-]+$/.test(authorization)) return failure(401, 'sign_in_required');
  const jwt = authorization.slice('Bearer '.length);
  const username = field(data.username).toLowerCase();
  const fullName = field(data.full_name);
  const department = field(data.department);
  if (!usernameFormat.test(username) || username === 'admin' ||
      !fullName || fullName.length > 120 || !department || department.length > 120) {
    return failure(400, 'invalid_account');
  }

  const check = await call('/rest/v1/rpc/uat_account_creation_check', {
    data: { requested_username: username }, jwt,
  });
  if (check.status === 401) return failure(401, 'sign_in_required');
  if (check.status === 403) return failure(403, 'forbidden');
  if (check.status === 409) return failure(409, 'account_username_taken');
  if (!check.ok) return failure(502, 'account_unavailable');
  const actorId = await check.json();
  if (typeof actorId !== 'string' || !uuidFormat.test(actorId)) return failure(502, 'account_unavailable');

  const email = 'uat-' + crypto.randomUUID() + '@hamhang-uat.example';
  const internalPassword = crypto.randomUUID() + crypto.randomUUID().slice(0, 23) + 'Aa1!';
  const account = await call('/auth/v1/admin/users', {
    data: { email, password: internalPassword, email_confirm: true },
    privileged: true,
  });
  const identity = await account.json().catch(() => null);
  if (!account.ok) {
    const code = identity?.error_code ?? identity?.code;
    if (['email_exists', 'user_already_exists'].includes(code) || account.status === 409) {
      return failure(409, 'account_email_taken');
    }
    if (code === 'weak_password') return failure(400, 'invalid_password');
    if (account.status === 400 || account.status === 422) return failure(400, 'invalid_account');
    if (account.status === 429) return failure(429, 'try_again_later');
    return failure(502, 'account_unavailable');
  }
  const id = identity?.id ?? identity?.user?.id;
  if (typeof id !== 'string' || !uuidFormat.test(id)) return failure(502, 'account_unavailable');

  const membership = await call('/rest/v1/rpc/uat_account_register_activation', {
    data: {
      actor_id: actorId, created_user_id: id, requested_username: username,
      requested_name: fullName, requested_department: department,
    },
    privileged: true,
  });
  if (membership.ok) return reply(await membership.json(), 201);

  // Compensate only when SQL explicitly rejected the transaction. A gateway or
  // network error could follow a committed registration, so retain that identity.
  const error = await membership.json().catch(() => null);
  if (['PT409', '42501', '22023', '23503'].includes(error?.code)) {
    await removeOrphan(id);
    if (error.code === 'PT409') return failure(409, 'account_username_taken');
    if (error.code === '42501') return failure(403, 'forbidden');
    return failure(400, 'invalid_account');
  }
  return failure(502, 'account_unavailable');
}

Deno.serve(async request => {
  if (request.method !== 'POST') return failure(405, 'method_not_allowed');
  if (!domain || !publishableKey || !serviceKey) return failure(503, 'account_unavailable');
  try {
    const data = await parse(request);
    if (data?.action === 'login') return await login(data);
    if (data?.action === 'setup_probe') return await setup(request, data, false);
    if (data?.action === 'setup_complete') return await setup(request, data, true);
    if (data?.action === 'create') return await create(request, data);
    return failure(400, 'invalid_account');
  } catch {
    return failure(502, 'account_unavailable');
  }
});

