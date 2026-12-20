import { calendarName, renderCalendarFeed } from './calendar-feed.mjs';
import { verifiedSyncIdentity, syncHub, needsSyncNotice, bestEffortSync, notifyCommittedMutation } from './sync-notifications.mjs';
import { googleCalendarApi, googleCalendarCallback, kickCalendarSync, syncGoogleCalendars } from './google-calendar-sync.mjs';
import { isWorkflowApi, isWorkflowAsset, workflowApi, workflowErrorResponse } from './workflow-api.mjs';
import { isReviewApi, isReviewAsset, reviewApi } from './review-api.mjs';
import { isHubSourceApi, hubSourceApi, resolveHubLaunchTarget } from './hub-source-api.mjs';
import { isAccessProvisioningApi, accessProvisioningApi, accessProvisioningDatabase } from './access-provisioning-api.mjs';
import adminDocumentHtml from './admin-document.mjs';
import { createHubSso, HubSsoError } from './hub-sso.mjs';
import { readNativeEntry, NativeEntryError } from './production-entry-native.mjs';
import { syntheticLocalContext, syntheticLocalMarker } from './synthetic-local-context.mjs';

// The verified bearer stays in this request's server-side context only.
import {productionMedia} from './review-prod-proxy.mjs';
async function hhcReadOnce(name, send) {
  const first = await send();
  if (first.status !== 500 || !['uat_tasks_completed','uat_profile','uat_workflow_list','hhc_hr_final_employees','hhc_cash_session_identity','hhc_inventory_verify_subject','hhc_hub_sso_current_identity'].includes(name)) return first;
  let timeout = /\berror="?57014\b/.test(first.headers.get('proxy-status') || '');
  if (!timeout) {
    try { timeout = (await first.clone().json()).code === '57014'; } catch {}
  }
  if (!timeout) return first;
  await first.body?.cancel().catch(()=>{});
  await new Promise(resolve=>setTimeout(resolve, 180 + Math.floor(Math.random()*220)));
  return send();
}
function guardHubSocket(upstream, verify) {
  const remote = upstream.webSocket;
  if (!remote) throw Error("sync_unavailable");
  const [client, local] = Object.values(new WebSocketPair());
  let closed=false, busy=false, pending=[], timer;
  const stop=()=>{
    if(closed)return;
    closed=true;clearInterval(timer);pending=[];
    for(const ws of [local,remote])try{ws.close(1008,"Session ended")}catch{}
  };
  const drain=async()=>{
    if(closed||busy)return;
    busy=true;
    try {
      await verify();
      if(closed)return;
      for(const data of pending.splice(0)) local.send(data);
    } catch {stop()} finally {busy=false}
  };
  for(const ws of [local,remote]){
    ws.addEventListener("close",stop);
    ws.addEventListener("error",stop);
  }
  local.addEventListener("message",({data})=>{
    if(data!=="ping"||closed)return stop();
    try{remote.send("ping")}catch{stop()}
  });
  remote.addEventListener("message",({data})=>{
    if(closed)return;
    if(typeof data!=="string"||data.length>1024||pending.length>=32)return stop();
    pending.push(data);void drain();
  });
  local.accept();remote.accept();
  timer=setInterval(drain,45000);
  return new Response(null,{status:101,webSocket:client});
}
const hubSsoSessions = new WeakMap();

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const username = /^[a-z0-9][a-z0-9._-]{2,49}$/i;
const activationCode = /^HHC-[A-F0-9]{24}$/;
const dateOnly = /^\d{4}-\d{2}-\d{2}$/;
const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const plannerTabs = new Set(['l','c','s','d','w','e','ec','k','tm']);
const bulkAccessActions = new Set(['grant_tabs','revoke_tabs','suspend','reactivate','grant_co_admin','revoke_co_admin']);
const calendarPath = '/calendar/subscription/';
// Preserve the former Cloudflare Assets aliases after removing the privileged
// document from the public asset namespace.
const adminDocumentPaths = new Set([
  '/admin', '/admin.html', '/admin/', '/admin/index', '/admin/index.html',
]);
const calendarRpc = {
  apple: 'calendar_subscription',
  google: 'calendar_google_subscription',
};
const receiptTypes = new Map([['application/pdf', 'pdf'], ['image/jpeg', 'jpg'], ['image/png', 'png']]);
const fiveMiB = 5 * 1024 * 1024;
// Capture the already bounded/parsed mutation input without teeing the body.
const syncInputs = new WeakMap();

class Failure extends Error {
  constructor(status, code, headers) {
    super(code);
    this.status = status;
    this.headers = headers;
  }
}

function json(value, status = 200, extras = {}) {
  return Response.json(value, {
    status,
    headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...extras }
  });
}

function plannerDeployment(env) {
  return env.APP_MODULES === 'planner' && (env.APP_ENV === 'UAT' || env.APP_ENV === 'PROD');
}

function workflowDeployment(env) {
  return env.APP_ENV === 'UAT' || (plannerDeployment(env) && env.WORKFLOWS_ENABLED === 'true');
}

function reviewDeployment(env) {
  return env.APP_ENV === 'UAT' || (workflowDeployment(env) && env.REVIEW_ENABLED === 'true');
}

function hubSourceDeployment(env) {
  return plannerDeployment(env) && env.HUB_SOURCE_API_ENABLED === 'true';
}

function reviewMediaOrigin(env) {
  try {
    const url = new URL(env.REVIEW_MEDIA_AGENT_ORIGIN);
    if (url.protocol === 'https:' && url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password) return url.origin;
  } catch {}
  return '';
}

function privateAdminDocument(request) {
  const headers = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' };
  if (!['GET', 'HEAD'].includes(request.method)) {
    return new Response(null, { status: 405, headers: { ...headers, allow: 'GET, HEAD' } });
  }
  return new Response(request.method === 'HEAD' ? null : adminDocumentHtml, { headers });
}

export async function runReviewCleanup(env) {
  if (!reviewDeployment(env) || !env.SUPABASE_URL || !env.SUPABASE_PUBLISHABLE_KEY ||
      !/^[a-f0-9]{64}$/i.test(env.REVIEW_CLEANUP_TOKEN || '')) return false;
  const response = await fetch(new URL('/functions/v1/uat-review-cleanup', env.SUPABASE_URL), {
    method: 'POST',
    headers: {
      authorization: `Bearer ${env.REVIEW_CLEANUP_TOKEN}`,
      apikey: env.SUPABASE_PUBLISHABLE_KEY,
      'content-type': 'application/json',
    },
    body: '{}',
  });
  if (!response.ok) throw new Error(`review_cleanup_${response.status}`);
  return true;
}

function hex(bytes) {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

async function calendarDigest(secret) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
  return hex(new Uint8Array(hash));
}

async function calendarSubscription(request, env, url, token, provider) {
  if (!plannerDeployment(env)) throw new Failure(404, 'not_found');
  const name = calendarRpc[provider];
  if (request.method === 'GET') return json(await rpc(env, token, name + '_status'));
  if (request.method === 'DELETE') return json(await rpc(env, token, name + '_delete'));
  if (request.method !== 'POST') throw new Failure(405, 'method_not_allowed');
  const { replace_existing = false } = await readJson(request, 1024);
  if (typeof replace_existing !== 'boolean') throw new Failure(400, 'invalid_body');
  const secret = hex(crypto.getRandomValues(new Uint8Array(32)));
  const state = await rpc(env, token, name + '_create', {
    token_digest_hex: await calendarDigest(secret),
    replace_existing
  });
  const providerPath = provider === 'google' ? 'google/' : '';
  const subscription_url = new URL(calendarPath + providerPath + secret + '.ics', url.origin).href;
  return json({ ...state, subscription_url }, 201, { 'referrer-policy': 'no-referrer' });
}

async function calendarFeed(request, env, url) {
  const headers = {
    'cache-control': 'private, no-store',
    'referrer-policy': 'no-referrer',
    'x-robots-tag': 'noindex, nofollow, noarchive',
    'x-content-type-options': 'nosniff',
  };
  const match = /^\/calendar\/subscription\/(google\/)?([a-f0-9]{64})\.ics$/.exec(url.pathname);
  if (!plannerDeployment(env) || !match) return new Response(null, { status: 404, headers });
  if (!['GET', 'HEAD'].includes(request.method)) {
    return new Response(null, { status: 405, headers: { ...headers, allow: 'GET, HEAD' } });
  }
  const [, google, secret] = match;
  const provider = google ? 'google' : 'apple';
  try {
    const feed = await rpc(env, null, calendarRpc[provider] + '_feed', { subscription_secret: secret });
    if (!feed) return new Response(null, { status: 404, headers });
    const calendar = request.method === 'HEAD' ? null :
      await renderCalendarFeed(feed.tasks, new URL('/planner.html', url.origin).href, {
        environment: env.APP_ENV, modifiedAt: feed.modified_at, provider
      });
    const filename = `hamhang-${env.APP_ENV.toLowerCase()}${google ? '-google' : ''}.ics`;
    return new Response(calendar, {
      headers: { ...headers, 'content-type': 'text/calendar; charset=utf-8',
        'content-disposition': `inline; filename="${filename}"` }
    });
  } catch {
    return new Response(null, { status: 503, headers: { ...headers, 'retry-after': '300' } });
  }
}

function sessionCookie(request, value, maxAge, purpose = 'session') {
  const secure = new URL(request.url).protocol === 'https:';
  const name = (secure ? '__Host-hamhang_' : 'hamhang_dev_') + purpose;
  const options = '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + maxAge;
  return name + '=' + value + options + (secure ? '; Secure' : '');
}

function session(request, { optional = false, purpose = 'session' } = {}) {
  if (purpose === 'session' && hubSsoSessions.has(request)) return hubSsoSessions.get(request);
  const name = (new URL(request.url).protocol === 'https:' ? '__Host-hamhang_' : 'hamhang_dev_') + purpose + '=';
  const part = (request.headers.get('cookie') || '').split(';').map(value => value.trim())
    .find(value => value.startsWith(name));
  const token = part?.slice(name.length);
  if (token && /^[A-Za-z0-9_.-]+$/.test(token)) return token;
  if (!optional) throw new Failure(401, 'sign_in_required');
}

async function body(request, maximum = 1_500_000) {
  if (Number(request.headers.get('content-length')) > maximum) throw new Failure(413, 'body_too_large');
  const reader = request.body?.getReader();
  if (!reader) throw new Failure(400, 'invalid_body');
  const chunks = [];
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > maximum) {
      await reader.cancel();
      throw new Failure(413, 'body_too_large');
    }
    chunks.push(value);
  }
  return new Blob(chunks);
}

async function readJson(request, maximum) {
  const payload = await body(request, maximum);
  try {
    const data = JSON.parse(await payload.text());
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
    const notice = syncInputs.get(request);
    if (notice) notice.data = data;
    return data;
  } catch {
    throw new Failure(400, 'invalid_body');
  }
}

function configured(env) {
  if (!env.SUPABASE_URL || !env.SUPABASE_PUBLISHABLE_KEY) throw new Failure(503, 'not_configured');
}

function visibleProfile(profile, env) {
  return env.APP_MODULES === 'planner' ? { ...profile, cash_role: 'none' } : profile;
}

function supabase(env, path, { token, method = 'POST', payload, contentType = 'application/json', extraHeaders = {} } = {}) {
  configured(env);
  const headers = { apikey: env.SUPABASE_PUBLISHABLE_KEY, 'content-type': contentType, ...extraHeaders };
  if (token) headers.authorization = 'Bearer ' + token;
  const local = syntheticLocalContext(env);
  return withSyntheticLease(local, () => fetch(new URL(path, env.SUPABASE_URL), {
    method,
    headers,
    body: payload === undefined || payload instanceof Blob ? payload : JSON.stringify(payload),
    redirect: 'manual'
  }));
}

async function rpc(env, token, name, payload = {}) {
  const upstream = await hhcReadOnce('uat_'+name,()=>supabase(env, '/rest/v1/rpc/uat_' + name, { token, payload }));
  const result = await upstream.json().catch(() => null);
  if (upstream.ok) return result;
  const code = result?.message;
  if (result?.code === '40001') {
    throw new Failure(409, 'planner_conflict');
  }
  if (result?.code === 'PT409') throw new Failure(409, code);
  if (result?.code === 'PT401' && code === 'task_sheet_forbidden') throw new Failure(401, code);
  if (upstream.status === 401) throw new Failure(401, 'sign_in_required');
  if (upstream.status === 403 && ['account_protected', 'planner_tab_forbidden', 'planner_forbidden'].includes(code)) {
    throw new Failure(403, code);
  }
  if (upstream.status === 403) throw new Failure(403, 'forbidden');
  if (result?.code === 'PT404') throw new Failure(404, code);
  if (result?.code === '23505') throw new Failure(409, 'account_conflict');
  if (result?.code === '22023') throw new Failure(400, code);
  if (upstream.status === 400) throw new Failure(400, 'invalid_body');
  throw new Failure(502, 'database_unavailable');
}

async function withSyntheticLease(local, operation) {
  if (!local) return operation();
  await local.check();
  const value = await operation();
  await local.check();
  return value;
}

function configuredHubSso(env, local) {
  return createHubSso({ env, local, store: env.PLANNER_SYNC,
    ...(env.HUB_SSO_SERVICE
      ? { fetchImpl: (input, init) => env.HUB_SSO_SERVICE.fetch(input, init) }
      : env.APP_ENV === 'UAT' ? { fetchImpl: fetch } : {}),
    verify: async (token, subject) => {
      const profile = await rpc(env, token, 'profile');
      if (typeof profile?.user_id !== 'string' || profile.user_id.toLowerCase() !== subject.toLowerCase()) {
        throw new Failure(401, 'sign_in_required');
      }
    },
  });
}

async function productionEntryCapability(request, env, url, local) {
  if (!plannerDeployment(env) || env.HUB_ENTRY_API_ENABLED !== 'true' || env.HUB_SSO_ENABLED !== 'true') return json({ error: 'not_found' }, 404);
  if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405, { allow: 'GET' });
  if (url.search || request.body !== null || (request.headers.get('content-length') || '0') !== '0' || request.headers.has('transfer-encoding')) {
    return json({ error: 'invalid_request' }, 400);
  }
  if (url.origin !== env.HUB_SSO_SOURCE_ORIGIN && url.origin !== local?.tuple.productionBackend) return json({ error: 'forbidden' }, 403);
  try {
    // Config readiness only: real Hub and DO availability are checked at use.
    configuredHubSso(env, local);
    const match = /^Bearer ([A-Za-z0-9_.-]{1,8192})$/.exec(request.headers.get('authorization') || '');
    const { subjectId } = await readNativeEntry({ token: match?.[1], rpc: (token, name) => withSyntheticLease(local, () => rpc(env, token, name)) });
    return json({ allowed: true, subjectId });
  } catch (error) {
    const status = error instanceof NativeEntryError ? error.status : 503;
    return json({ error: status === 401 ? 'sign_in_required' : status === 403 ? 'forbidden' : 'source_unavailable' }, status);
  }
}

async function accountFunction(env, token, payload, extraHeaders) {
  const response = await supabase(env, '/functions/v1/uat-accounts', { token, payload, extraHeaders });
  const result = await response.json().catch(() => null);
  if (response.ok && result) return result;
  const known = ['invalid_credentials', 'sign_in_required', 'forbidden', 'account_username_taken',
    'account_email_taken', 'invalid_account', 'invalid_password', 'try_again_later', 'account_unavailable',
    'account_invalid_activation', 'account_password_policy'];
  if (known.includes(result?.error)) {
    const retryAfter = response.headers.get('retry-after');
    throw new Failure(response.status, result.error, response.status === 429 && /^[1-9]\d{0,3}$/.test(retryAfter)
      ? { 'retry-after': retryAfter } : undefined);
  }
  throw new Failure(502, 'account_unavailable');
}

async function limitAuthentication(request, env, limiter) {
  const source = request.headers.get('cf-connecting-ip') || 'unknown';
  if (!limiter && plannerDeployment(env)) throw new Failure(503, 'account_unavailable');
  if (limiter && !(await limiter.limit({ key: source })).success) {
    throw new Failure(429, 'try_again_later', { 'retry-after': '60' });
  }
  return source;
}

function passwordActivationConfigured(env) {
  return env.ACCOUNT_ACTIVATION_ENABLED !== 'false' && /^[a-f0-9]{64}$/.test(env.SETUP_WORKER_KEY ?? '') &&
    (!plannerDeployment(env) || typeof env.SETUP_RATE_LIMIT?.limit === 'function');
}

function legacyCredentialDeployment(env) {
  return env.APP_ENV === 'UAT';
}

async function passwordSetupHeaders(request, env) {
  if (!passwordActivationConfigured(env)) throw new Failure(503, 'account_unavailable');
  const key = env.SETUP_WORKER_KEY;
  const source = await limitAuthentication(request, env, env.SETUP_RATE_LIMIT);
  const text = new TextEncoder();
  const hmac = await crypto.subtle.importKey('raw', text.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sourceHash = await crypto.subtle.sign('HMAC', hmac, text.encode(source));
  return { 'x-hamhang-setup-key': key, 'x-hamhang-setup-source': hex(new Uint8Array(sourceHash)) };
}

async function emailPassword(env, email, password) {
  const response = await supabase(env, '/auth/v1/token?grant_type=password', { payload: { email, password } });
  if (response.status === 429) throw new Failure(429, 'try_again_later');
  if (!response.ok) throw new Failure(response.status >= 500 ? 502 : 401, 'invalid_credentials');
  return response.json();
}

function employeePinConfigured(env) {
  return env.APP_ENV === 'UAT' && /^[a-f0-9]{64}$/.test(env.EMPLOYEE_PIN_PEPPER || '');
}

async function employeePinRpc(env, operation, input, token) {
  const response = await supabase(env, '/rest/v1/rpc/uat_employee_pin_worker', {
    token, payload: { operation, input }, extraHeaders: { 'x-hamhang-setup-key': env.SETUP_WORKER_KEY || '' },
  });
  const result = await response.json().catch(() => null);
  if (response.ok && result) {
    if (result.retry_after > 0) throw new Failure(429, 'try_again_later', { 'retry-after': String(result.retry_after) });
    return result;
  }
  const code = result?.message;
  if (token && response.status === 401) throw new Failure(401, 'sign_in_required');
  if (code === 'account_invalid_activation' || code === 'sign_in_required') throw new Failure(401, code);
  if (['account_pin_policy', 'account_password_policy'].includes(code)) throw new Failure(400, code);
  if (code === 'account_credential_changed') throw new Failure(409, code);
  throw new Failure(502, 'account_unavailable');
}

const pinShape = /^[0-9]{6}$/;
const weakPins = new Set(['012345', '123450', '123456', '234567', '345678', '456789', '567890',
  '098765', '987654', '876543', '765432', '654321', '543210', '121212', '123123', '112233', '696969']);

async function derivePinCredential(env, userId, value, choosing = false) {
  if (!pinShape.test(value) || (choosing && (/^(\d)\1{5}$/.test(value) || weakPins.has(value)))) {
    throw new Failure(choosing ? 400 : 401, choosing ? 'account_pin_policy' : 'invalid_credentials');
  }
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(env.EMPLOYEE_PIN_PEPPER),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signed = await crypto.subtle.sign('HMAC', key, encoder.encode('hamhang-employee-pin-v1:' + userId + ':' + value));
  return hex(new Uint8Array(signed)) + 'Aa1!';
}

function credentialReply(request, value, { access = '', transition = '', age = 0 } = {}) {
  const response = json(value, 200, { 'set-cookie': sessionCookie(request, access, access ? age : 0) });
  response.headers.append('set-cookie', sessionCookie(request, transition, transition ? age : 0, 'pin_setup'));
  return response;
}

async function employeeLogin(request, env, identifier, provided) {
  const account = await employeePinRpc(env, 'begin', { identifier });
  if (account.enabled === false) return null;
  if (!account.user_id || !account.email) throw new Failure(401, 'invalid_credentials');
  if (account.mode === 'pin' && identifier.toLowerCase() !== account.username) throw new Failure(401, 'invalid_credentials');
  const secret = account.mode === 'pin' ? await derivePinCredential(env, account.user_id, provided) : provided;
  const auth = await emailPassword(env, account.email, secret);
  if (!/^[A-Za-z0-9_.-]+$/.test(auth.access_token || '')) throw new Failure(502, 'account_unavailable');
  const proof = await employeePinRpc(env, 'verified', { user_id: account.user_id, mode: account.mode }, auth.access_token);
  if (proof.required) {
    return credentialReply(request, { credential_setup_required: proof.required, username: proof.username },
      { transition: auth.access_token, age: 300 });
  }
  const profile = await rpc(env, auth.access_token, 'profile');
  return credentialReply(request, visibleProfile(profile, env), { access: auth.access_token, age: auth.expires_in || 3600 });
}

async function login(request, env) {
  const { identifier, email, password } = await readJson(request, 4096);
  const value = identifier ?? email;
  if (typeof value !== 'string' || !value.trim() || value.length > 254 ||
      typeof password !== 'string' || !password || password.length > 256) {
    throw new Failure(400, 'invalid_credentials');
  }
  const loginId = value.trim();
  if (!loginId.includes('@') && !username.test(loginId)) throw new Failure(401, 'invalid_credentials');
  await limitAuthentication(request, env, env.LOGIN_RATE_LIMIT);
  if (employeePinConfigured(env)) {
    const result = await employeeLogin(request, env, loginId, password);
    if (result) return result;
  }
  const auth = loginId.includes('@')
    ? await emailPassword(env, loginId, password)
    : await accountFunction(env, undefined, { action: 'login', username: loginId.toLowerCase(), password });
  if (!/^[A-Za-z0-9_.-]+$/.test(auth.access_token || '')) throw new Failure(502, 'account_unavailable');
  const profile = await rpc(env, auth.access_token, 'profile');
  return json(visibleProfile(profile, env), 200, { 'set-cookie': sessionCookie(request, auth.access_token, auth.expires_in || 3600) });
}

async function passwordSetup(request, env, complete) {
  const setupHeaders = await passwordSetupHeaders(request, env);
  const { identifier, activation_code, new_password } = await readJson(request, 4096);
  const loginId = typeof identifier === 'string' ? identifier.trim().toLowerCase() : '';
  const code = typeof activation_code === 'string' ? activation_code.trim().toUpperCase() : '';
  if (!loginId || loginId.length > 254 || (!loginId.includes('@') && !username.test(loginId)) ||
    !activationCode.test(code)) throw new Failure(400, 'account_invalid_activation');
  if (complete && (typeof new_password !== 'string' || !new_password || new_password.length > 256)) {
    throw new Failure(400, 'account_password_policy');
  }
  if (employeePinConfigured(env)) {
    const input = { identifier: loginId, activation_code: code,
      source_hash: setupHeaders['x-hamhang-setup-source'], attempt_kind: complete ? 'complete' : 'probe' };
    const account = await employeePinRpc(env, 'activation_mode', input);
    if (account.enabled !== false) {
      if (!complete) return json({ setup_required: true, credential: account.required, username: account.username });
      const credential = account.required === 'pin'
        ? await derivePinCredential(env, account.user_id, new_password, true) : new_password;
      return json(await employeePinRpc(env, 'activation_finish', { ...input, mode: account.required, credential }));
    }
  }
  await accountFunction(env, undefined, {
    action: complete ? 'setup_complete' : 'setup_probe',
    identifier: loginId, activation_code: code, ...(complete ? { new_password } : {})
  }, setupHeaders);
  return json(complete ? { ok: true } : { setup_required: true });
}

async function finishEmployeeTransition(request, env) {
  if (!employeePinConfigured(env)) throw new Failure(404, 'not_found');
  const token = session(request, { purpose: 'pin_setup' });
  await limitAuthentication(request, env, env.SETUP_RATE_LIMIT);
  const { new_password } = await readJson(request, 2048);
  if (typeof new_password !== 'string' || !new_password || new_password.length > 256) {
    throw new Failure(400, 'account_password_policy');
  }
  const account = await employeePinRpc(env, 'transition_mode', {}, token);
  if (!account.required) throw new Failure(401, 'sign_in_required');
  const credential = account.required === 'pin'
    ? await derivePinCredential(env, account.user_id, new_password, true) : new_password;
  const result = await employeePinRpc(env, 'transition_finish', { mode: account.required, credential }, token);
  return json(result, 200, { 'set-cookie': sessionCookie(request, '', 0, 'pin_setup') });
}

async function uploadReceipt(request, env, token, id) {
  const extension = receiptTypes.get(request.headers.get('content-type'));
  if (!extension) throw new Failure(400, 'unsupported_receipt');
  const profile = await rpc(env, token, 'profile');
  const path = profile.user_id + '/' + id + '/' + crypto.randomUUID() + '.' + extension;
  const payload = await body(request, fiveMiB);
  if (!payload.size) throw new Failure(400, 'unsupported_receipt');
  const result = await supabase(env, '/storage/v1/object/uat-receipts/' + path, {
    token, payload, contentType: request.headers.get('content-type')
  });
  if (!result.ok) {
    const error = await result.json().catch(() => null);
    if ([401, 403].includes(result.status) || ['401', '403'].includes(String(error?.statusCode))) {
      throw new Failure(403, 'forbidden');
    }
    throw new Failure(502, 'receipt_upload_failed');
  }
  return json(await rpc(env, token, 'cash_attach', { request_id: id, file_path: path }));
}

async function downloadReceipt(env, token, id) {
  const result = await rpc(env, token, 'cash_detail', { request_id: id });
  const path = result.request.receipt_path;
  if (!path) throw new Failure(404, 'receipt_missing');
  const upstream = await supabase(env, '/storage/v1/object/authenticated/uat-receipts/' + path, {
    token, method: 'GET'
  });
  if (!upstream.ok) throw new Failure(upstream.status === 403 ? 403 : 404, 'receipt_missing');
  return new Response(upstream.body, {
    headers: {
      'content-type': 'application/octet-stream',
      'content-disposition': 'attachment; filename="receipt.' + path.split('.').at(-1) + '"',
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store'
    }
  });
}

// Authorize against the existing personal task projection before reading source context.
async function taskContext(env, token, id) {
  if (typeof id !== 'string' || id.length > 300 || !id) throw new Failure(400, 'invalid_task');
  const data = await rpc(env, token, 'tasks');
  const task = data.tasks?.find(item => item.id === id);
  if (!task) throw new Failure(404, 'task_not_found');
  const detail = { task, statuses: [], assignees: [], channels: [] };
  if (task.source !== 'clip') return { detail };
  const match = /^clip:(.+):(\d{4}-\d{2}-\d{2}):([1-9]\d{0,3})$/.exec(id);
  if (!match) return { detail };
  const profile = await rpc(env, token, 'profile');
  if (!profile || profile.planner_role === 'none') return { detail };
  const tab = ['tm', 'c', 'l', 'e', 'ec', 's', 'k'].find(value => profile.planner_tabs?.includes(value));
  if (!tab) return { detail };
  const [, tid, day, sequence] = match;
  const slice = await rpc(env, token, 'planner_slice', { active_tab: tab, starts_on: day, ends_on: day });
  const state = slice.state;
  const template = state.t?.find(item => item.id === tid);
  if (!template) return { detail };
  const row = state.o?.find(item => item.tid === tid && item.k === day && (item.n || 1) === Number(sequence)) ||
    { tid, k: day, n: Number(sequence) };
  const status = row.st || template.st || '';
  const people = row.edx || row.ed?.length ? (row.ed || []) : (template.ded || []);
  const channels = row.ch?.length ? row.ch : (template.chs || []);
  const administrator = profile.planner_role === 'admin';
  const editable = administrator || profile.planner_role === 'team' && people.includes(profile.planner_person_id);
  const locked = state.st?.some(item => item.n === status && item.adm);
  Object.assign(detail, {
    status, posting_on: day, edit_start: row.et || day, edit_end: row.ete || null,
    hours: row.oeh ?? template.eh ?? null,
    assignees: people.map(person => slice.directory?.people?.find(item => item.id === person)?.n || person),
    channels: channels.map(channel => state.ch?.find(item => item.id === channel)).filter(item => item?.on).map(item => item.s || item.n),
    statuses: editable && (administrator || !locked) && ['tm', 'c', 'l', 'e', 'ec'].includes(tab)
      ? (state.st || []).filter(item => administrator || !item.adm).map(item => item.n) : [],
    version: slice.version, tab
  });
  return { detail, row };
}

function hubLaunchRedirect(url, location, extras = {}) {
  return new Response(null, { status: 303, headers: {
    location: new URL(location, url.origin).href,
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    ...extras,
  } });
}

const reauthName = '__Host-pl_reauth';
const reauthCookie = age => `${reauthName}=${age ? '1' : ''}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${age}`;
function reauthAttempted(request) {
  const parts = (request.headers.get('cookie') || '').split(';').map(value => value.trim())
    .filter(value => value.split('=', 1)[0].trim() === reauthName);
  if (!parts.length) return false;
  if (parts.length !== 1 || parts[0] !== reauthName + '=1') throw new HubSsoError(401);
  return true;
}
async function retryHubSso(request, url, sso, continuation = '/') {
  if (reauthAttempted(request)) throw new HubSsoError(401);
  const start = new Request(new URL('/auth/sso/start', url), { method: 'GET', headers: request.headers });
  const response = await sso.begin(start, continuation);
  response.headers.append('set-cookie', reauthCookie(300));
  return response;
}

function hubUiOrigin(env, local) {
  if (local && env.HUB_UI_ORIGIN === local.tuple.hub) return local.tuple.hub;
  try {
    const value = new URL(env.HUB_UI_ORIGIN);
    const establishedLoopback = ['localhost', '127.0.0.1'].includes(value.hostname);
    const phaseOneHub = env.APP_ENV === 'UAT' && value.origin === 'http://127.0.0.2:56960';
    if (value.protocol === 'http:' && (establishedLoopback || phaseOneHub) &&
        value.pathname === '/' && !value.search && !value.hash && !value.username && !value.password) return value.origin;
  } catch {}
  return '';
}

function hubIdentityMismatchPage(env, local) {
  const hub = hubUiOrigin(env, local);
  return new Response('<!doctype html><html lang="th"><meta charset="utf-8"><meta name="viewport" content="width=device-width">'
    + '<title>เปิดงานไม่ได้</title><main><h1>เปิดงานไม่ได้</h1>'
    + '<p>บัญชี Production Line ไม่ตรงกับผู้รับงาน ลิงก์นี้จะไม่สลับบัญชีให้อัตโนมัติ</p>'
    + '<p><a href="/">ไปหน้าหลักเพื่อออกจากระบบ</a>'
    + (hub ? ' · <a href="' + hub + '">กลับ Hamhang Hub</a>' : '') + '</p></main></html>', {
    status: 403,
    headers: {
      'cache-control': 'no-store',
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    },
  });
}

async function redeemHubLaunch(request, env, url, sso, local) {
  if (!hubSourceDeployment(env)) return json({ error: 'not_found' }, 404);
  if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405, { allow: 'GET' });
  const match = /^\/hub\/task\/launch\/([A-Za-z0-9_-]{43})$/.exec(url.pathname);
  if (!match) return json({ error: 'not_found' }, 404);
  const code = match[1];
  const hub = syncHub(env);
  if (!hub) return json({ error: 'launch_unavailable' }, 503);
  let launch;
  try { launch = await withSyntheticLease(local, () => hub.peekHubLaunch({ code })); }
  catch { return json({ error: 'launch_unavailable' }, 503); }
  if (!launch) return json({ error: 'not_found' }, 404);
  const token = sso ? hubSsoSessions.get(request) : session(request, { optional: true });
  const login = () => hubLaunchRedirect(url, '/?hubLaunch=' + encodeURIComponent(code));
  if (!token && sso) {
    const start = new Request(new URL('/auth/sso/start', url), { method: 'GET', headers: request.headers });
    try { return sso.hasSession(request) ? await retryHubSso(request, url, sso, url.pathname) : await sso.begin(start, url.pathname); }
    catch (error) {
      const status = error instanceof HubSsoError ? error.status : 503;
      return json({ error: status === 401 ? 'sign_in_required' : status === 403 ? 'forbidden' : 'sso_unavailable' }, status, { 'cache-control': 'no-store' });
    }
  }
  if (!token) return login();
  let profile;
  try { profile = await withSyntheticLease(local, () => rpc(env, token, 'profile')); }
  catch (error) {
    if (error instanceof Failure && error.status === 401) {
      return hubLaunchRedirect(url, '/?hubLaunch=' + encodeURIComponent(code), {
        'set-cookie': sessionCookie(request, '', 0),
      });
    }
    if (error instanceof Failure && error.status === 403) return json({ error: 'forbidden' }, 403);
    return json({ error: 'source_unavailable' }, 503);
  }
  if (!profile?.user_id || profile.user_id.toLowerCase() !== launch.actorId) {
    return hubIdentityMismatchPage(env, local);
  }
  let target;
  try {
    target = launch.entry === 'personal-tasks' && launch.taskId === undefined ? { href: '/' } : await resolveHubLaunchTarget((token, name, payload) => withSyntheticLease(local, () => rpc(env, token, name, payload)), token, launch.taskId, {
      workflowEnabled: Array.isArray(profile.planner_tabs) && profile.planner_tabs.includes('w'),
      actorId: profile.user_id,
    });
  } catch (error) {
    if (error?.status === 404) return json({ error: 'not_found' }, 404);
    if (error?.status === 409) return json({ error: 'launch_stale' }, 409);
    return json({ error: 'source_unavailable' }, 503);
  }
  if (target.href !== launch.href) return json({ error: 'launch_stale' }, 409);
  let consumed;
  try { consumed = await withSyntheticLease(local, () => hub.consumeHubLaunch({ code, actorId: profile.user_id, taskId: launch.taskId, entry: launch.entry })); }
  catch { return json({ error: 'launch_unavailable' }, 503); }
  if (!consumed?.ok) {
    if (consumed?.reason === 'identity_mismatch') return hubIdentityMismatchPage(env, local);
    if (consumed?.reason === 'task_mismatch') return json({ error: 'launch_stale' }, 409);
    return json({ error: 'not_found' }, 404);
  }
  if (consumed.href !== launch.href) return json({ error: 'launch_unavailable' }, 503);
  return hubLaunchRedirect(url, consumed.href);
}

async function api(request, env, url, ctx, local) {
  const { pathname } = url;
  const { method } = request;
  const accessManaged = env.ACCESS_PROVISIONING_MANAGED === 'true';
  if (accessManaged && (
    (pathname === '/api/admin/users' && (method === 'POST' || method === 'PUT')) ||
    (pathname === '/api/admin/users/bulk' && method === 'PUT')
  )) {
    throw new Failure(403, 'access_managed_by_hub');
  }
  if (isAccessProvisioningApi(pathname)) {
    const database = accessProvisioningDatabase(env.SUPABASE_URL && env.SUPABASE_PUBLISHABLE_KEY
      ? (name, payload, token) => supabase(env, '/rest/v1/rpc/uat_' + name, {
        token: env.SUPABASE_PUBLISHABLE_KEY, payload, extraHeaders: { 'x-access-provisioning-token': token },
      }) : null, body);
    return accessProvisioningApi(request, env, {
      pathname, database, readBody: body,
      disconnect: userId => bestEffortSync(env, ctx, hub => hub.disconnect({ userIds: [userId] })),
    });
  }
  if (isHubSourceApi(pathname)) {
    return hubSourceApi(request, env, {
      ...(local ? { launchOrigin: local.tuple.production } : {}),
      rpc: (token, name, payload) => withSyntheticLease(local, () => rpc(env, token, name, payload)),
      issueLaunch(record) {
        const hub = syncHub(env);
        if (!hub) throw new Failure(503, 'launch_unavailable');
        return withSyntheticLease(local, () => hub.issueHubLaunch(record));
      },
    });
  }
  if (pathname === '/api/internal/review-media/commit') {
    return reviewApi(request, env, url, null, ctx);
  }
  if (pathname === '/api/sync') {
    if (request.headers.get('origin') !== url.origin) throw new Failure(403, 'origin_forbidden');
    if (method !== 'GET') throw new Failure(405, 'method_not_allowed');
    const area = url.searchParams.get('area');
    const reviewScope = url.searchParams.get('scope');
    if (area !== null && area !== 'review') throw new Failure(400, 'invalid_sync_scope');
    if (area === 'review' ? !uuid.test(reviewScope || '') : reviewScope !== null) throw new Failure(400, 'invalid_sync_scope');
    const token = session(request);
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') throw new Failure(426, 'websocket_required');
    const profile = await rpc(env, token, 'profile');
    const identity = verifiedSyncIdentity(token, profile?.user_id);
    if (!profile?.user_id || !identity) throw new Failure(401, 'sign_in_required');
    if (area === 'review') {
      const authorized = await rpc(env, token, 'review_snapshot', {
        target_scope: reviewScope.toLowerCase(), root_after: 0, root_limit: 1, reply_limit: 0,
      });
      if (authorized?.scope?.id !== reviewScope.toLowerCase()) throw new Failure(403, 'forbidden');
    }
    const hub = syncHub(env);
    if (!hub) throw new Failure(503, 'sync_unavailable');
    // Forward only authenticated identity metadata, never cookies or client headers.
    return hub.fetch(new Request('https://sync.internal/connect', { headers: {
      upgrade: 'websocket', 'x-sync-user': identity.userId,
      'x-sync-session': identity.sessionId, 'x-sync-expires': String(identity.expiresAt),
      ...(area === 'review' ? { 'x-sync-area': 'review', 'x-sync-scope': reviewScope.toLowerCase() } : {}),
    } }));
  }
  if (pathname === '/api/internal/task-sheet' && method === 'POST' &&
      (env.APP_ENV === 'UAT' || plannerDeployment(env))) {
    const authorization = request.headers.get('authorization') || '';
    const token = /^Bearer ([a-f\d]{64})$/.exec(authorization)?.[1];
    if (!token) throw new Failure(401, 'task_sheet_forbidden');
    const { after_event = 0 } = await readJson(request, 512);
    if (!Number.isSafeInteger(after_event) || after_event < 0) throw new Failure(400, 'invalid_cursor');
    return json(await rpc(env, null, 'task_sheet_feed', { sync_token: token, after_event }));
  }
  if (method !== 'GET' && request.headers.get('origin') !== url.origin) throw new Failure(403, 'origin_forbidden');
  if (!legacyCredentialDeployment(env) && (
      (method === 'POST' && ['/api/login/activation', '/api/login/setup', '/api/login/credential',
        '/api/admin/users/password-reset'].includes(pathname)) ||
      (method === 'GET' && pathname === '/api/admin/users/password-history')
  )) throw new Failure(404, 'not_found');
  if (pathname === '/api/login' && method === 'POST') return login(request, env);
  if (pathname === '/api/login/activation' && method === 'POST') return passwordSetup(request, env, false);
  if (pathname === '/api/login/setup' && method === 'POST') return passwordSetup(request, env, true);
  if (pathname === '/api/login/credential' && method === 'POST') return finishEmployeeTransition(request, env);
  if (pathname === '/api/logout' && method === 'POST') {
    const token = session(request, { optional: true });
    if (token) {
      try {
        if (legacyCredentialDeployment(env)) await rpc(env, token, 'revoke_current_session');
        const identity = verifiedSyncIdentity(token);
        if (identity) await bestEffortSync(env, ctx, hub => hub.disconnect({ sessionId: identity.sessionId }));
      } catch (error) {
        if (!(error instanceof Failure) || error.status !== 401) throw error;
      }
    }
    return json({ ok: true }, 200, { 'set-cookie': sessionCookie(request, '', 0) });
  }
  const token = session(request);
  if (isReviewApi(pathname)) return reviewApi(request, env, url, token, ctx);
  if (isWorkflowApi(pathname)) return workflowApi(request, env, url, token);
  if (pathname === '/api/resources/briefs' && method === 'GET') {
    const profile = await rpc(env, token, 'profile');
    if (!profile?.user_id) throw new Failure(403, 'account_unavailable');
    let destination;
    try { destination = new URL(env.BRIEF_DRIVE_FOLDER_URL); } catch {}
    if (!destination || destination.protocol !== 'https:' || destination.hostname !== 'drive.google.com' ||
        destination.port || destination.username || destination.password ||
        !/^\/drive\/folders\/[A-Za-z0-9_-]+\/?$/.test(destination.pathname)) {
      throw new Failure(503, 'brief_folder_unavailable');
    }
    return new Response(null, { status: 303, headers: {
      location: destination.href, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff'
    } });
  }
  if (pathname === '/api/tasks/detail' && method === 'GET') {
    const context = await taskContext(env, token, url.searchParams.get('id'));
    return json(context.detail);
  }
  if (pathname === '/api/tasks/status' && method === 'PUT') {
    const { id, status, version } = await readJson(request, 4096);
    if (!Number.isInteger(version) || version < 0 || typeof status !== 'string') throw new Failure(400, 'invalid_planner');
    const { detail, row } = await taskContext(env, token, id);
    if (!row || !detail.statuses.includes(status)) throw new Failure(403, 'planner_forbidden');
    if (detail.version !== version) throw new Failure(409, 'planner_conflict');
    return json(await rpc(env, token, 'planner_patch', { expected_version: version, active_tab: detail.tab,
      changes: { o: { upsert: [{ ...row, st: status }], remove: [] } } }));
  }
  if (pathname === '/api/calendar/subscription') return calendarSubscription(request, env, url, token, 'apple');
  if (pathname === '/api/calendar/subscription/google') return calendarSubscription(request, env, url, token, 'google');
  if (/^\/api\/calendar\/google-sync(?:\/(?:complete|retry))?$/.test(pathname)) {
    return googleCalendarApi({ request, env, url, ctx, token, readJson,
      getProfile: () => rpc(env, token, 'profile') });
  }
  if (pathname === '/api/me' && method === 'GET') {
    const profile = visibleProfile(await rpc(env, token, 'profile'), env);
    const result = ['admin', 'co_admin'].includes(profile?.system_role)
      ? { ...profile, can_reset_password: passwordActivationConfigured(env), access_managed: accessManaged }
      : { ...profile, access_managed: accessManaged };
    delete result.session_source;
    return json(hubSsoSessions.has(request) ? { ...result, session_source: 'hub' } : result);
  }
  if (pathname === '/api/tasks' && method === 'GET') {
    const view = url.searchParams.get('active') === '1' ? 'tasks_active' : 'tasks';
    return json(await rpc(env, token, view));
  }
  if (pathname === '/api/tasks/completed' && method === 'GET') {
    const input = url.searchParams.get('page') ?? '1';
    const page = Number(input);
    if (!/^[1-9]\d*$/.test(input) || page > 2147483647) throw new Failure(400, 'invalid_page');
    return json(await rpc(env, token, 'tasks_completed', { requested_page: page }));
  }
  if (pathname === '/api/tasks/assignees' && method === 'GET') return json(await rpc(env, token, 'task_assignees'));
  if (pathname === '/api/tasks/personal' && method === 'POST') {
    const { title, description = '', planned_on = null } = await readJson(request, 16384);
    if (typeof title !== 'string' || typeof description !== 'string' ||
      (planned_on !== null && (typeof planned_on !== 'string' || !dateOnly.test(planned_on)))) {
      throw new Failure(400, 'invalid_personal_task');
    }
    return json(await rpc(env, token, 'personal_task_create', {
      task_title: title, task_description: description, scheduled_date: planned_on
    }), 201);
  }
  if (pathname === '/api/tasks' && method === 'POST') {
    const { title, description, assignee_id, due_at } = await readJson(request, 16384);
    if (typeof title !== 'string' || typeof description !== 'string' || !uuid.test(assignee_id || '') ||
      typeof due_at !== 'string' || !timestamp.test(due_at)) throw new Failure(400, 'invalid_task');
    return json(await rpc(env, token, 'task_create', {
      task_title: title, task_description: description, target_id: assignee_id, deadline: due_at
    }), 201);
  }
  if (pathname === '/api/tasks/plan' && method === 'PUT') {
    const { id, planned_on } = await readJson(request, 4096);
    if (typeof id !== 'string' || id.length > 128 ||
      (planned_on !== null && (typeof planned_on !== 'string' || !dateOnly.test(planned_on)))) {
      throw new Failure(400, 'invalid_task');
    }
    return json(await rpc(env, token, 'task_plan', { target_task: id, scheduled_date: planned_on }));
  }
  if (pathname === '/api/tasks/complete' && method === 'POST') {
    const { id, done } = await readJson(request, 4096);
    if (typeof id !== 'string' || id.length > 128 || typeof done !== 'boolean') throw new Failure(400, 'invalid_task');
    return json(await rpc(env, token, 'task_complete', { target_task: id, completed: done }));
  }
  if (pathname === '/api/tasks/check' && method === 'POST') {
    const { id, checked } = await readJson(request, 4096);
    if (typeof id !== 'string' || id.length > 128 || typeof checked !== 'boolean') throw new Failure(400, 'invalid_task');
    return json(await rpc(env, token, 'task_check', { target_task: id, checked }));
  }
  if (pathname === '/api/admin/people' && method === 'GET') return json(await rpc(env, token, 'admin_people'));
  if (pathname === '/api/admin/team-groups') {
    if (method === 'GET') return json(await rpc(env, token, 'admin_team_groups'));
    if (method === 'POST' || method === 'PUT') {
      const { id, name, member_ids } = await readJson(request, 8192);
      if ((method === 'PUT' && (typeof id !== 'string' || !uuid.test(id))) ||
        typeof name !== 'string' || !Array.isArray(member_ids) || member_ids.length > 100 ||
        !member_ids.every(id => typeof id === 'string' && uuid.test(id))) {
        throw new Failure(400, 'invalid_team_group');
      }
      return json(await rpc(env, token, 'admin_save_team_group', {
        target_id: method === 'POST' ? null : id, group_name: name, member_ids
      }), method === 'POST' ? 201 : 200);
    }
    if (method === 'DELETE') {
      const { id } = await readJson(request, 512);
      if (typeof id !== 'string' || !uuid.test(id)) throw new Failure(400, 'invalid_team_group');
      return json(await rpc(env, token, 'admin_delete_team_group', { target_id: id }));
    }
  }
  if (pathname === '/api/admin/users' && method === 'GET') return json(await rpc(env, token, 'admin_users'));
  if (pathname === '/api/admin/users/password-history' && method === 'GET') {
    return json(await rpc(env, token, 'admin_password_history'));
  }
  if (pathname === '/api/admin/users/password-reset' && method === 'POST') {
    if (!passwordActivationConfigured(env)) throw new Failure(503, 'account_unavailable');
    const { target_id } = await readJson(request, 512);
    if (typeof target_id !== 'string' || !uuid.test(target_id)) throw new Failure(400, 'invalid_account');
    return json(await rpc(env, token, 'account_reset_password', { target_id }));
  }
  if (pathname === '/api/admin/users/bulk' && method === 'PUT') {
    const { target_ids, action, planner_tabs = [] } = await readJson(request, 8192);
    if (!Array.isArray(target_ids) || !target_ids.length || target_ids.length > 100 ||
        !target_ids.every(id => typeof id === 'string' && uuid.test(id)) ||
        !bulkAccessActions.has(action) || !Array.isArray(planner_tabs) ||
        planner_tabs.some(tab => !plannerTabs.has(tab))) throw new Failure(400, 'invalid_bulk_access');
    return json(await rpc(env, token, 'admin_bulk_planner_access', {
      target_ids, access_action: action, requested_tabs: planner_tabs
    }));
  }
  if (pathname === '/api/admin/users' && method === 'POST') {
    const input = await readJson(request, 8192);
    return json(await accountFunction(env, token, { ...input, action: 'create' }), 201);
  }
  if (pathname === '/api/admin/users' && method === 'PUT') {
    const { target_id, changes } = await readJson(request, 8192);
    if (!uuid.test(target_id || '') || !changes || typeof changes !== 'object' || Array.isArray(changes)) {
      throw new Failure(400, 'invalid_account');
    }
    return json(await rpc(env, token, 'admin_update_user', { target_id, changes }));
  }
  if (method === 'GET' && ['/api/planner', '/api/planner/export'].includes(pathname)) {
    const active_tab = url.searchParams.get('tab');
    const starts_on = url.searchParams.get('from');
    const ends_on = url.searchParams.get('to');
    if (!plannerTabs.has(active_tab)) throw new Failure(400, 'invalid_planner_tabs');
    if (!dateOnly.test(starts_on) || !dateOnly.test(ends_on)) throw new Failure(400, 'invalid_planner_range');
    const slice = await rpc(env, token, 'planner_slice', { active_tab, starts_on, ends_on });
    if (pathname === '/api/planner') return json(slice);

    const table = url.searchParams.get('table');
    if (!slice.export_tables.includes(table)) throw new Failure(403, 'planner_tab_forbidden');
    if (table === 'settings') return json({ state: { st: slice.state.st, cfg: slice.state.cfg } });
    const context = {
      channels: ['t', 'o'].includes(table) ? (slice.state.ch || []).map(({ id, n, s }) => ({ id, n, s })) : [],
      people: ['t', 'o', 'w'].includes(table) ? (slice.directory?.people || slice.state.pp || []).map(({ id, n }) => ({ id, n })) : [],
      templates: table === 'o' ? (slice.state.t || []).map(({ id, n, st, chs, ded, eh, note }) => ({ id, n, st, chs, ded, eh, note })) : [],
    };
    return json({ state: { [table]: table === 'pp' ? slice.directory.people : slice.state[table] }, context });
  }
  if (pathname === '/api/planner' && method === 'PUT') {
    const { version, changes, tab } = await readJson(request);
    if (!plannerTabs.has(tab)) throw new Failure(400, 'invalid_planner_tabs');
    if (!Number.isInteger(version) || version < 0 || !changes || typeof changes !== 'object' || Array.isArray(changes)) {
      throw new Failure(400, 'invalid_planner');
    }
    return json(await rpc(env, token, 'planner_patch', { expected_version: version, active_tab: tab, changes }));
  }
  if (pathname === '/api/planner/restore' && method === 'POST') {
    const { version, tab } = await readJson(request, 4096);
    if (!Number.isInteger(version) || version < 0) throw new Failure(400, 'invalid_planner');
    if (!plannerTabs.has(tab)) throw new Failure(400, 'invalid_planner_tabs');
    return json(await rpc(env, token, 'planner_restore_scoped', { expected_version: version, active_tab: tab }));
  }
  if (pathname === '/api/cash' && method === 'GET') return json(await rpc(env, token, 'cash_list'));
  const [, , , id, action] = pathname.split('/');
  if (!pathname.startsWith('/api/cash/') || !uuid.test(id || '') || pathname.split('/').length > 5) {
    throw new Failure(404, 'not_found');
  }
  if (!action && method === 'GET') return json(await rpc(env, token, 'cash_detail', { request_id: id }));
  if (!action && method === 'PUT') {
    const { description, amountSatang } = await readJson(request, 8192);
    return json(await rpc(env, token, 'cash_save', { request_id: id, request_description: description, request_amount: amountSatang }));
  }
  if (action === 'transition' && method === 'POST') {
    const input = await readJson(request, 8192);
    return json(await rpc(env, token, 'cash_transition', {
      request_id: id, requested_action: input.action, action_note: input.note ?? ''
    }));
  }
  if (action === 'receipt' && method === 'POST') return uploadReceipt(request, env, token, id);
  if (action === 'receipt' && method === 'GET') return downloadReceipt(env, token, id);
  throw new Failure(404, 'not_found');
}

const baseWorker = {
  async scheduled(_controller, env) {
    await Promise.allSettled([
      syncGoogleCalendars(env, undefined, 3),
      runReviewCleanup(env),
    ]);
  },
  async fetch(request, env, ctx, local) {
    const url = new URL(request.url);
    const workflow = isWorkflowApi(url.pathname);
    const review = isReviewApi(url.pathname);
    const adminDocument = adminDocumentPaths.has(url.pathname);
    if ((!workflowDeployment(env) && (workflow || isWorkflowAsset(url.pathname))) ||
        (!reviewDeployment(env) && (review || isReviewAsset(url.pathname)))) {
      return workflowErrorResponse(404, 'not_found');
    }
    if (env.APP_ENV === 'PROD' && env.APP_MODULES !== 'planner') {
      return json({ error: 'not_configured', ...(url.pathname === '/api/me' ? { session_mode: 'hub' } : {}) }, 503);
    }
    if (url.pathname === '/calendar/google/callback') return googleCalendarCallback(request, env, url);
    if (url.pathname.startsWith(calendarPath)) return calendarFeed(request, env, url);
    if (url.pathname === '/api/hub/entry/capability') return productionEntryCapability(request, env, url, local);
    const ssoPath = url.pathname.startsWith('/auth/sso/');
    const launchPath = url.pathname.startsWith('/hub/task/launch/');
    // Final Planner uses the Hub identity; native credential login remains UAT-only.
    const hubOnly = plannerDeployment(env) && (env.APP_ENV === 'PROD' || env.HUB_SSO_ENABLED === 'true');
    const rootDocument = request.method === 'GET' && url.pathname === '/';
    const loginPath = url.pathname === '/api/login' || url.pathname.startsWith('/api/login/');
    const profileMode = hubOnly && url.pathname === '/api/me' ? { session_mode: 'hub' } : {};
    const ssoLogin = env.HUB_SSO_ENABLED === 'true' && url.pathname.startsWith('/api/login') &&
      (request.headers.get('cookie') || '').split(';').some(part => part.trim().split('=', 1)[0] === '__Host-pl_sso');
    const sourceService = isAccessProvisioningApi(url.pathname) || isHubSourceApi(url.pathname) ||
      ['/api/internal/review-media/commit', '/api/internal/task-sheet'].includes(url.pathname);
    const mediaPath = url.pathname.startsWith('/v1/');
    const needsSso = mediaPath || ssoPath || ssoLogin || launchPath || adminDocument || (hubOnly && rootDocument) ||
      (url.pathname.startsWith('/api/') && url.pathname !== '/api/health' && !url.pathname.startsWith('/api/login') && !sourceService);
    let sso, clearReauth = false;
    if (hubOnly && env.HUB_SSO_ENABLED !== 'true' && (needsSso || loginPath)) {
      return json({ error: 'sso_unavailable', ...profileMode }, 503, { 'cache-control': 'no-store' });
    }
    if (hubOnly && loginPath) return json({ error: 'not_found' }, 404, { 'cache-control': 'no-store' });
    if (ssoPath && env.HUB_SSO_ENABLED !== 'true') return json({ error: 'not_found' }, 404);
    if (needsSso && env.HUB_SSO_ENABLED === 'true') {
      try {
        sso = configuredHubSso(env, local);
        if (ssoLogin) {
          if (request.method !== 'POST' || request.headers.get('origin') !== url.origin) {
            return json({ error: 'forbidden' }, 403, { 'cache-control': 'no-store' });
          }
          try {
            await sso.current(request);
            return json({ error: 'sign_in_required' }, 409, { 'cache-control': 'no-store' });
          } catch (error) {
            if (!(error instanceof HubSsoError) || error.status !== 401) throw error;
          }
          // Retire only the unusable source handle; the first login's body is
          // deliberately not forwarded to the native identity provider.
          const retired = await sso.end(request);
          return new Response(JSON.stringify({ error: 'sign_in_required' }), { status: 401, headers: retired.headers });
        }
        if (ssoPath) {
          if (url.pathname === '/auth/sso/start') return await sso.begin(request);
          if (url.pathname === '/auth/sso/callback') return await sso.callback(request);
          if (url.pathname === '/auth/sso/continue') return await sso.continue(request);
          if (url.pathname === '/auth/sso/return') return sso.returnToHub(request);
          return json({ error: 'not_found' }, 404);
        }
        const beginHub = () => sso.begin(new Request(new URL('/auth/sso/start', url), { method: 'GET', headers: request.headers }));
        if (hubOnly && rootDocument && !sso.hasSession(request)) return await beginHub();
        if (hubOnly && adminDocument && !sso.hasSession(request)) return hubLaunchRedirect(url, '/');
        if (hubOnly && needsSso && url.pathname.startsWith('/api/') && !sso.hasSession(request)) {
          return json({ error: 'sign_in_required', ...profileMode }, 401, { 'cache-control': 'no-store' });
        }
        if (sso.hasSession(request)) {
          if (url.pathname === '/api/logout') return await sso.end(request);
          let current;
          try { current = await sso.current(request); }
          catch (error) {
            if (hubOnly && (rootDocument || adminDocument) && error instanceof HubSsoError && error.status === 401) {
              const response = hubLaunchRedirect(url, '/auth/sso/return');
              response.headers.append('set-cookie', '__Host-pl_sso=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0');
              response.headers.append('set-cookie', reauthCookie(0));
              return response;
            }
            if (!(hubOnly && launchPath && error instanceof HubSsoError && error.status === 401)) throw error;
          }
          if (url.pathname === '/api/sync' && typeof WebSocketPair !== 'function') return json({error:'sso_sync_unavailable'},503);
          if (current) {
            hubSsoSessions.set(request, current.token);
            if (hubOnly && (rootDocument || launchPath)) clearReauth = reauthAttempted(request);
          }
        }
      } catch (error) {
        const status = error instanceof HubSsoError ? error.status : 503;
        return json({ error: status === 401 ? 'sign_in_required' : status === 403 ? 'forbidden' : 'sso_unavailable', ...profileMode }, status, { 'cache-control': 'no-store' });
      }
    }
    if (mediaPath) return productionMedia(request,env,hubSsoSessions.get(request));
    if (launchPath) {
      const response = await redeemHubLaunch(request, env, url, sso, local);
      if (clearReauth) response.headers.append('set-cookie', reauthCookie(0));
      return response;
    }
    if ((env.APP_MODULES === 'planner' || env.APP_ENV === 'PROD') &&
        (/^\/cash(?:\/|\.|$)/.test(url.pathname) || /^\/api\/cash(?:\/|$)/.test(url.pathname))) {
      return json({ error: 'not_found' }, 404);
    }
    if (url.pathname === '/api/health') return json({ environment: env.APP_ENV || 'UAT', configured: Boolean(env.SUPABASE_URL && env.SUPABASE_PUBLISHABLE_KEY) });
    if (url.pathname.startsWith('/api/')) {
      const notice = env.PLANNER_SYNC && needsSyncNotice(request, url) ? {} : null;
      if (notice) syncInputs.set(request, notice);
      try {
        const response = await api(request, env, url, ctx, local);
        if (url.pathname === "/api/sync" && response.status === 101 && hubSsoSessions.has(request)) {
          const original = verifiedSyncIdentity(session(request));
          return guardHubSocket(response, async () => {
            const fresh = await sso.current(request);
            const identity = verifiedSyncIdentity(fresh.token, fresh.subjectId);
            if (!original || !identity || original.sessionId !== identity.sessionId || original.userId !== identity.userId) throw Error("expired");
            if (url.searchParams.get("area") === "review") {
              const scope = url.searchParams.get("scope").toLowerCase();
              const snapshot = await rpc(env,fresh.token,"review_snapshot",{target_scope:scope,root_after:0,root_limit:1,reply_limit:0});
              if (snapshot?.scope?.id !== scope) throw Error("denied");
            }
          });
        }
        if (response.ok && ((request.method === 'PUT' && url.pathname === '/api/planner') ||
          (request.method === 'POST' && url.pathname === '/api/planner/restore') ||
          (request.method === 'PUT' && ['/api/admin/users', '/api/admin/users/bulk'].includes(url.pathname)))) {
          kickCalendarSync(env, ctx);
        }
        if (notice && response.ok) await notifyCommittedMutation({
          path: url.pathname, method: request.method, data: notice.data,
        }, env, ctx, session(request));
        return response;
      } catch (error) {
        if (workflow && error instanceof Failure) return workflowErrorResponse(error.status, error.message);
        if (error instanceof Failure) return json({ error: error.message, ...profileMode }, error.status, error.headers);
        console.error('Hamhang API failure', error);
        return json({ error: 'service_unavailable', ...profileMode }, 502);
      } finally {
        if (notice) syncInputs.delete(request);
      }
    }
    if (adminDocument) {
      try {
        const profile = await rpc(env, session(request), 'profile');
        if (profile.system_role !== 'admin' && profile.system_role !== 'co_admin') {
          throw new Failure(403, 'forbidden');
        }
      } catch (error) {
        if (error instanceof Failure && [401, 403].includes(error.status)) {
          return new Response(null, { status: 303, headers: { location: new URL('/', url).href, 'cache-control': 'no-store' } });
        }
        return json({ error: 'account_unavailable' }, 502);
      }
    }
    const asset = adminDocument ? privateAdminDocument(request) : await env.ASSETS.fetch(request);
    const headers = new Headers(asset.headers);
    if (clearReauth) headers.append('set-cookie', reauthCookie(0));
    if (adminDocument) headers.set('cache-control', 'no-store');
    headers.set('x-content-type-options', 'nosniff');
    headers.set('referrer-policy', 'no-referrer');
    headers.set('x-frame-options', 'DENY');
    const socketOrigin = (url.protocol === 'https:' ? 'wss://' : 'ws://') + url.host;
    const reviewDocument = ['/review','/review.html','/review/'].includes(url.pathname);
    const uploadDocument = reviewDeployment(env) && ['/', '/workflows.html'].includes(url.pathname);
    const mediaOrigin = reviewDocument || uploadDocument ? reviewMediaOrigin(env) : '';
    const mediaSource = mediaOrigin ? ' ' + mediaOrigin : '';
    const reviewSources = reviewDocument ? ' blob:' + mediaSource : '';
    headers.set('content-security-policy', "default-src 'self'; connect-src 'self' " + socketOrigin + mediaSource +
      "; media-src 'self'" + reviewSources +
      "; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'" + (local ? '' : ' https://fonts.googleapis.com') + "; font-src 'self' data:" + (local ? '' : ' https://fonts.gstatic.com') + "; img-src 'self' data:"
      + reviewSources +
      "; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    const response = new Response(asset.body, { status: asset.status, headers });
    if ((env.APP_ENV !== 'PROD' && !hubOnly) || !response.body || !headers.get('content-type')?.startsWith('text/html')) {
      return response;
    }
    const rewrite = new HTMLRewriter().on('html', { element: element => {
        if (env.APP_ENV === 'PROD') {
          element.setAttribute('data-app-env', 'PROD');
          element.setAttribute('data-workflows-enabled', String(workflowDeployment(env)));
          element.setAttribute('data-review-enabled', String(reviewDeployment(env)));
        }
        if (hubOnly) element.setAttribute('data-session-mode', 'hub');
      } });
    if (env.APP_ENV !== 'PROD') return rewrite.transform(response);
    return rewrite.on('[data-workflow-only]', { element: element => {
        if (workflowDeployment(env)) element.removeAttribute('data-workflow-only');
        else element.remove();
      } })
      .on('[data-review-only]', { element: element => {
        if (reviewDeployment(env)) element.removeAttribute('data-review-only');
        else element.remove();
      } })
      .on('#open-login-activation', { element: element => {
        if (!passwordActivationConfigured(env)) element.setAttribute('hidden', '');
      } })
      .on('#login-activation', { element: element => {
        if (!passwordActivationConfigured(env)) element.setAttribute('hidden', '');
      } })
      .on('[data-uat-only]', { element: element => element.remove() })
      .on('[data-prod-text]', { element: element => {
        element.setInnerContent(element.getAttribute('data-prod-text'));
        element.removeAttribute('data-prod-text');
      } })
      .on('[data-calendar-name]', { element: element => element.setInnerContent(calendarName('PROD')) })
      .transform(response);
  }
};

export default {
  async scheduled(event, env, ctx) {
    if (env?.PL_SYNTHETIC_LOCAL !== undefined || syntheticLocalMarker(env)) return;
    return baseWorker.scheduled(event, env, ctx);
  },
  async fetch(request, env, ctx) {
    let local;
    try {
      local=syntheticLocalContext(env);
      if(!local) {
        if(syntheticLocalMarker(env) || (env?.APP_ENV==='UAT' && new URL(request.url).hostname==='production.localhost')) throw Error('fixture_unavailable');
        return baseWorker.fetch(request, env, ctx);
      }
      const url=new URL(request.url);
      if(url.origin!==local.tuple.production && url.origin!==local.tuple.productionBackend) throw Error('fixture_unavailable');
      if(url.origin===local.tuple.productionBackend && !isHubSourceApi(url.pathname) && url.pathname!=='/api/hub/entry/capability') throw Error('fixture_unavailable');
      await local.check();
      const response=await baseWorker.fetch(request, env, ctx, local);
      await local.check();
      return response;
    } catch {return json({error:'fixture_unavailable'},503,{'cache-control':'no-store'});}
  }
};

