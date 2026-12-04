import { verifiedSyncIdentity } from './sync-notifications.mjs';
import { syntheticLocalMarker } from './synthetic-local-context.mjs';

const scope = 'https://www.googleapis.com/auth/calendar.app.created';
const callbackPath = '/calendar/google/callback';
const apiPath = '/api/calendar/google-sync';
const googleApi = 'https://www.googleapis.com/calendar/v3';
const text = new TextEncoder();

class CalendarError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
  }
}

export function calendarSyncEnabled(env) {
  if (env?.PL_SYNTHETIC_LOCAL !== undefined || syntheticLocalMarker(env)) return false;
  return env.APP_ENV === 'UAT' && env.APP_MODULES === 'planner' &&
    Boolean(env.GOOGLE_CALENDAR_ORIGIN && env.GOOGLE_CALENDAR_CLIENT_ID && env.GOOGLE_CALENDAR_CLIENT_SECRET &&
      /^[a-f0-9]{64}$/.test(env.GOOGLE_CALENDAR_SYNC_KEY || '') &&
      /^[a-f0-9]{64}$/.test(env.GOOGLE_CALENDAR_TOKEN_KEY || ''));
}

const encode = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)))
  .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const decode = value => Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), ch => ch.charCodeAt(0));
const digest = value => crypto.subtle.digest('SHA-256', text.encode(value));
const random = () => encode(crypto.getRandomValues(new Uint8Array(32)));
const requestOptions = { redirect: 'error' };

async function tokenKey(env) {
  const key = await digest('hamhang-google-calendar-token-v1:' + env.GOOGLE_CALENDAR_TOKEN_KEY);
  return crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

async function seal(env, user, token) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: text.encode(user) },
    await tokenKey(env), text.encode(token));
  return encode(iv) + '.' + encode(data);
}

async function unseal(env, user, value) {
  const [iv, data] = value.split('.');
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: decode(iv), additionalData: text.encode(user) },
    await tokenKey(env), decode(data));
  return new TextDecoder().decode(plain);
}

async function database(env, operation, input = {}) {
  const response = await fetch(new URL('/rest/v1/rpc/uat_google_calendar_worker', env.SUPABASE_URL), {
    ...requestOptions,
    method: 'POST',
    signal: AbortSignal.timeout(4000),
    headers: {
      apikey: env.SUPABASE_PUBLISHABLE_KEY,
      'content-type': 'application/json',
      'x-hamhang-calendar-key': env.GOOGLE_CALENDAR_SYNC_KEY,
    },
    body: JSON.stringify({ operation, input }),
  });
  if (response.status === 409) throw new CalendarError(409, 'calendar_connection_busy');
  if (!response.ok) throw new CalendarError(502, 'calendar_database_unavailable');
  return response.json();
}

function oauthConfig(env) {
  return { client_id: env.GOOGLE_CALENDAR_CLIENT_ID, client_secret: env.GOOGLE_CALENDAR_CLIENT_SECRET };
}

async function tokenRequest(env, parameters) {
  const response = await fetch('https://oauth2.googleapis.com/token', {
    ...requestOptions,
    method: 'POST',
    signal: AbortSignal.timeout(5000),
    body: new URLSearchParams({ ...oauthConfig(env), ...parameters }),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.access_token) {
    const invalid = response.status === 400 && result?.error === 'invalid_grant';
    throw new CalendarError(502, invalid ? 'reconnect_required' : 'calendar_google_unavailable');
  }
  return result;
}

async function google(token, path, method, payload, acceptable = []) {
  const response = await fetch(googleApi + path, {
    ...requestOptions,
    method,
    signal: AbortSignal.timeout(5000),
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  if (!response.ok && !acceptable.includes(response.status)) {
    const body = response.status === 403 ? await response.json().catch(() => null) : null;
    const reason = body?.error?.errors?.[0]?.reason;
    const invalid = [401, 404].includes(response.status) ||
      (response.status === 403 && ['forbidden', 'insufficientPermissions'].includes(reason));
    throw new CalendarError(502, invalid ? 'reconnect_required' : 'calendar_google_unavailable');
  }
  return response;
}

async function revoke(token) {
  const response = await fetch('https://oauth2.googleapis.com/revoke', {
    ...requestOptions,
    method: 'POST',
    signal: AbortSignal.timeout(5000),
    body: new URLSearchParams({ token }),
  });
  if (response.ok) return;
  const body = await response.json().catch(() => null);
  if (response.status === 400 && body?.error === 'invalid_token') return;
  throw new CalendarError(502, 'calendar_google_unavailable');
}

const calendarResource = id => '/calendars/' + encodeURIComponent(id);

async function eventId(taskId) {
  return 'hh' + Array.from(new Uint8Array(await digest(taskId)), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function writePlannerEvent(token, calendarId, task, update) {
  const id = await eventId(task.id);
  const collection = calendarResource(calendarId) + '/events';
  const item = collection + '/' + id;
  const nextDay = new Date(Date.parse(task.due_date + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10);
  const payload = {
    id, summary: task.title || 'งานจาก Hamhang',
    start: { date: task.due_date }, end: { date: nextDay },
    status: 'confirmed', visibility: 'private', reminders: { useDefault: false },
  };
  if (update) {
    const response = await google(token, item, 'PUT', payload, [404, 410]);
    if (response.ok) return;
  }
  const response = await google(token, collection, 'POST', payload, [409]);
  if (response.status === 409) await google(token, item, 'PUT', payload);
}

async function beginOAuth(env, identity) {
  const state = random();
  const verifier = random();
  await database(env, 'oauth_begin', {
    ...identity, challenge: encode(await digest(state)), verifier,
  });
  const address = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  address.search = new URLSearchParams({
    client_id: env.GOOGLE_CALENDAR_CLIENT_ID,
    redirect_uri: env.GOOGLE_CALENDAR_ORIGIN + callbackPath,
    response_type: 'code', scope, access_type: 'offline', prompt: 'consent select_account',
    state, code_challenge: encode(await digest(verifier)), code_challenge_method: 'S256',
  });
  return { authorization_url: address.href };
}

async function completeOAuth(env, identity, input) {
  if (typeof input.state !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(input.state) ||
      typeof input.code !== 'string' || input.code.length < 1 || input.code.length > 2048) {
    throw new CalendarError(400, 'calendar_oauth_invalid');
  }
  const claim = { ...identity, challenge: encode(await digest(input.state)) };
  const attempt = await database(env, 'oauth_take', claim);
  if (!attempt) throw new CalendarError(400, 'calendar_oauth_invalid');
  let created;
  let tokens;
  try {
    tokens = await tokenRequest(env, {
      code: input.code, code_verifier: attempt.verifier, grant_type: 'authorization_code',
      redirect_uri: env.GOOGLE_CALENDAR_ORIGIN + callbackPath,
    });
    if (!tokens.refresh_token || !tokens.scope?.split(/\s+/).includes(scope)) {
      throw new CalendarError(400, 'calendar_consent_required');
    }
    const encrypted = await seal(env, identity.user_id, tokens.refresh_token);
    let calendarId = attempt.calendar_id;
    if (calendarId) {
      const existing = await google(tokens.access_token, calendarResource(calendarId), 'GET', undefined, [404, 410]);
      if (!existing.ok) calendarId = null;
    }
    if (!calendarId) {
      const calendar = await google(tokens.access_token, '/calendars', 'POST', {
        summary: 'Hamhang – แพลนลงคลิป (UAT)', timeZone: 'Asia/Bangkok',
      });
      created = calendarId = (await calendar.json()).id;
      if (!calendarId) throw new CalendarError(502, 'calendar_google_unavailable');
    }
    const connection = { ...claim, calendar_id: calendarId, encrypted_token: encrypted };
    const accepted = await database(env, 'oauth_save', connection)
      .catch(() => database(env, 'oauth_save', connection));
    if (!accepted) {
      if (created) await google(tokens.access_token, calendarResource(created), 'DELETE', undefined, [404, 410]);
      throw new CalendarError(409, 'calendar_connection_busy');
    }
  } finally {
    await database(env, 'oauth_release', claim).catch(() => {});
  }
}

const eventFingerprint = async task => encode(await digest(JSON.stringify([task.title, task.due_date])));

async function syncJob(env, job) {
  const lock = { user_id: job.user_id, lease: job.lease, disconnecting: job.disconnecting };
  const events = Object.assign(Object.create(null), job.events);
  const finish = values => database(env, 'finish', { ...lock, revision: job.revision, ...values });
  try {
    const desired = new Map(job.tasks.map(task => [task.id, task]));
    const removals = Object.keys(events).filter(id => !desired.has(id)).sort();
    const updates = [];
    for (const task of desired.values()) {
      const hash = await eventFingerprint(task);
      if (events[task.id] !== hash) updates.push({ task, hash, known: Object.hasOwn(events, task.id) });
    }
    if (!job.disconnecting && !removals.length && !updates.length) return finish({ complete: true });

    const refresh = await unseal(env, job.user_id, job.encrypted_token);
    if (job.disconnecting && job.calendar_removed) {
      await revoke(refresh);
      return finish({ disconnected: true });
    }
    const tokens = await tokenRequest(env, { refresh_token: refresh, grant_type: 'refresh_token' });
    const currentRefresh = tokens.refresh_token || refresh;
    const replacement = tokens.refresh_token ? await seal(env, job.user_id, currentRefresh) : undefined;
    if (job.disconnecting) {
      if (!await database(env, 'reserve', { ...lock, encrypted_token: replacement })) return finish({});
      await google(tokens.access_token, calendarResource(job.calendar_id), 'DELETE', undefined, [404, 410]);
      if (!await database(env, 'reserve', { ...lock, calendar_removed: true })) return finish({});
      await revoke(currentRefresh);
      return finish({ disconnected: true });
    }

    // Persist attempted inserts before contacting Google. A lost response followed
    // by a Planner deletion still leaves a record for the next run to remove.
    const limit = 6;
    const deletes = removals.slice(0, limit);
    const writes = updates.slice(0, limit - deletes.length);
    for (const { task } of writes) events[task.id] = null;
    if (!await database(env, 'reserve', { ...lock, encrypted_token: replacement, events })) return finish({});

    for (const id of deletes) {
      const path = calendarResource(job.calendar_id) + '/events/' + await eventId(id);
      await google(tokens.access_token, path, 'DELETE', undefined, [404, 410]);
      delete events[id];
    }
    for (const { task, hash, known } of writes) {
      await writePlannerEvent(tokens.access_token, job.calendar_id, task, known);
      events[task.id] = hash;
    }
    return finish({ events, complete: deletes.length + writes.length === removals.length + updates.length });
  } catch (error) {
    const code = error instanceof CalendarError && error.message === 'reconnect_required'
      ? 'reconnect_required' : 'calendar_google_unavailable';
    return finish({ error: code, events });
  }
}

export async function syncGoogleCalendars(env, userId, parallel = 2) {
  if (!calendarSyncEnabled(env)) return;
  const operations = Array.from({ length: parallel }, async () => {
    const job = await database(env, 'claim', { user_id: userId });
    if (job) await syncJob(env, job);
  });
  const outcomes = await Promise.allSettled(operations);
  if (outcomes.some(outcome => outcome.status === 'rejected')) console.warn('Hamhang Google Calendar queue unavailable');
}

export function kickCalendarSync(env, ctx, userId) {
  if (calendarSyncEnabled(env) && ctx?.waitUntil) ctx.waitUntil(syncGoogleCalendars(env, userId, userId ? 1 : 2));
}

const responseHeaders = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY' };

export function googleCalendarCallback(request, env, url) {
  if (!calendarSyncEnabled(env) || env.GOOGLE_CALENDAR_ORIGIN !== url.origin || request.method !== 'GET') {
    return new Response(null, { status: 404, headers: responseHeaders });
  }
  // The main session is SameSite=Strict. Finish from a same-origin POST made
  // after the callback document loads, with the original authenticated session.
  const nonce = random();
  return new Response('<!doctype html><html lang="th"><meta charset="utf-8"><title>เชื่อม Google Calendar</title>' +
    '<p id="result" role="status">กำลังเชื่อม Google Calendar…</p><p><a href="/">กลับไป My Task</a></p>' +
    '<script nonce="' + nonce + '">' +
    'const p=new URLSearchParams(location.search);history.replaceState(null,"",location.pathname);' +
    'const status=document.getElementById("result");' +
    'if(p.has("error"))status.textContent="ยกเลิกการอนุญาต Google Calendar";' +
    'else fetch("' + apiPath + '/complete",{method:"POST",headers:{"content-type":"application/json"},' +
    'body:JSON.stringify({code:p.get("code"),state:p.get("state")})}).then(r=>{' +
    'if(r.ok)location.replace("/");else status.textContent=r.status===401?' +
    '"กรุณาเข้าสู่ระบบ Hamhang แล้วเชื่อมใหม่":"เชื่อม Google Calendar ไม่สำเร็จ กรุณาลองอีกครั้ง";' +
    '}).catch(()=>{status.textContent="เชื่อม Google Calendar ไม่สำเร็จ กรุณาลองอีกครั้ง";});</script>', {
    headers: { ...responseHeaders, 'content-type': 'text/html; charset=utf-8',
      'content-security-policy': "default-src 'none'; frame-ancestors 'none'; connect-src 'self'; script-src 'nonce-" + nonce + "'" },
  });
}

export async function googleCalendarApi({ request, env, url, ctx, token, getProfile, readJson }) {
  const reply = (data, status = 200) => Response.json(data, { status, headers: responseHeaders });
  if (env.APP_ENV !== 'UAT' || env.APP_MODULES !== 'planner') return reply({ error: 'not_found' }, 404);
  if (!calendarSyncEnabled(env) || env.GOOGLE_CALENDAR_ORIGIN !== url.origin) return reply({ state: 'unavailable' }, 503);
  const profile = await getProfile();
  const actor = verifiedSyncIdentity(token, profile?.user_id);
  if (!actor || profile?.user_id !== actor.userId) return reply({ error: 'sign_in_required' }, 401);
  const identity = { user_id: actor.userId, session_id: actor.sessionId };
  try {
    if (url.pathname === apiPath && request.method === 'GET') {
      return reply(await database(env, 'status', identity));
    }
    if (url.pathname === apiPath && request.method === 'POST') return reply(await beginOAuth(env, identity));
    if (url.pathname === apiPath + '/complete' && request.method === 'POST') {
      await completeOAuth(env, identity, await readJson(request, 4096));
    } else if (url.pathname === apiPath + '/retry' && request.method === 'POST') {
      await database(env, 'retry', identity);
    } else if (url.pathname === apiPath && request.method === 'DELETE') {
      await database(env, 'disconnect', { ...identity, forget: url.searchParams.get('forget') === '1' });
    } else {
      return reply({ error: 'method_not_allowed' }, 405);
    }
    kickCalendarSync(env, ctx, actor.userId);
    return reply(await database(env, 'status', identity), 202);
  } catch (error) {
    if (error instanceof CalendarError) return reply({ error: error.message }, error.status);
    if (error.status) throw error;
    return reply({ error: 'calendar_service_unavailable' }, 502);
  }
}

