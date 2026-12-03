import { DurableObject } from 'cloudflare:workers';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED_AREAS = new Set(['planner', 'tasks']);
const MAX_ROOM_SOCKETS = 256;
const MAX_USER_SOCKETS = 16;
const MAX_SESSION_SOCKETS = 8;
const HUB_LAUNCH_PREFIX = 'hub-launch:';
const HUB_LAUNCH_TTL_MS = 60_000;
const MAX_HUB_LAUNCHES = 1000;
const HUB_TASK_ID = /^[A-Za-z0-9:._-]{1,256}$/;
const HUB_LAUNCH_CODE = /^[A-Za-z0-9_-]{43}$/;
const SSO_TRANSACTION_KEY = 'sso:transaction';
const SSO_SESSION_KEY = 'sso:session';
const SSO_MAX_TRANSACTION_MS = 5 * 60_000;
const SSO_MAX_SESSION_MS = 24 * 60 * 60_000;
const SSO_SECRET = /^[A-Za-z0-9_-]{43}$/;
const PKCE_VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

function ssoContinuation(value) {
  return value === '/' || typeof value === 'string' && /^\/hub\/task\/launch\/[A-Za-z0-9_-]{43}$/.test(value);
}

function exactKeys(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function validTransaction(value) {
  return exactKeys(value, ['state', 'verifier', 'continuation', 'expiresAt']) &&
    typeof value.state === 'string' && SSO_SECRET.test(value.state) &&
    typeof value.verifier === 'string' && PKCE_VERIFIER.test(value.verifier) &&
    ssoContinuation(value.continuation) && Number.isSafeInteger(value.expiresAt);
}

function sessionExpiry(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)) return NaN;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return NaN;
  const canonical = value.replace(/(?:\.(\d{1,3}))?Z$/, (_, fraction = '') => '.' + fraction.padEnd(3, '0') + 'Z');
  return new Date(parsed).toISOString() === canonical ? parsed : NaN;
}

function validSession(value) {
  return exactKeys(value, ['ref', 'subjectId', 'continuation', 'expiresAt']) &&
    typeof value.ref === 'string' && SSO_SECRET.test(value.ref) &&
    typeof value.subjectId === 'string' && UUID.test(value.subjectId) &&
    ssoContinuation(value.continuation) && Number.isFinite(sessionExpiry(value.expiresAt));
}

function launchHref(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 2048 || !value.startsWith('/') || value.startsWith('//')) {
    throw new TypeError('Invalid Hub launch destination');
  }
  const parsed = new URL(value, 'https://production-line.local');
  if (parsed.origin !== 'https://production-line.local' || parsed.username || parsed.password || parsed.hash) {
    throw new TypeError('Invalid Hub launch destination');
  }
  return parsed.pathname + parsed.search;
}

function launchCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function userScope(value) {
  if (value === undefined) return null;
  if (!Array.isArray(value) || value.length > 256 || value.some(id => typeof id !== 'string' || !UUID.test(id))) {
    throw new TypeError('Invalid sync recipient scope');
  }
  return new Set(value.map(id => id.toLowerCase()));
}

function connectionIdentity(request) {
  const userId = request.headers.get('x-sync-user');
  const sessionId = request.headers.get('x-sync-session');
  const expiry = request.headers.get('x-sync-expires');
  const area = request.headers.get('x-sync-area');
  const scopeId = request.headers.get('x-sync-scope');
  if (!UUID.test(userId || '') || !UUID.test(sessionId || '') || !/^\d+$/.test(expiry || '')) return null;
  const expiresAt = Number(expiry) * 1000;
  if (!Number.isSafeInteger(expiresAt) || expiresAt > 8.64e15 || expiresAt <= Date.now()) return null;
  if (area === null && scopeId === null) return { userId: userId.toLowerCase(), sessionId: sessionId.toLowerCase(), expiresAt };
  if (area !== 'review' || !UUID.test(scopeId || '')) return null;
  return { userId: userId.toLowerCase(), sessionId: sessionId.toLowerCase(), expiresAt,
    area: 'review', scopeId: scopeId.toLowerCase() };
}

// Only the authenticated Worker may call this binding. No public route forwards
// arbitrary requests or RPC bodies here; attachments contain identity, never JWTs.
export class PlannerSyncHub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  async fetch(request) {
    if (request.method !== 'GET') return new Response('Method not allowed', { status: 405 });
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('WebSocket required', { status: 426 });
    }
    const identity = connectionIdentity(request);
    if (!identity) return new Response('Invalid sync session', { status: 401 });

    const sockets = this.#liveSockets();
    const userCount = sockets.filter(({ identity: value }) => value.userId === identity.userId).length;
    const sessionCount = sockets.filter(({ identity: value }) => value.sessionId === identity.sessionId).length;
    if (sockets.length >= MAX_ROOM_SOCKETS || userCount >= MAX_USER_SOCKETS || sessionCount >= MAX_SESSION_SOCKETS) {
      return new Response('Too many sync connections', { status: 429, headers: { 'Retry-After': '30' } });
    }

    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(identity);
    await this.#scheduleExpiry();
    return new Response(null, { status: 101, webSocket: client });
  }

  async invalidate({ areas, userIds } = {}) {
    if (!Array.isArray(areas) || areas.length === 0 || areas.length > 16 || areas.some(area => !ALLOWED_AREAS.has(area))) {
      throw new TypeError('Invalid sync areas');
    }
    const recipients = userScope(userIds);
    // Construct the payload explicitly: RPC callers cannot accidentally publish
    // task titles, identifiers, tokens or other fields supplied in the input.
    const message = JSON.stringify({ type: 'invalidate', areas: [...new Set(areas)] });
    let sent = 0;
    for (const { socket, identity } of this.#liveSockets()) {
      if (identity.area === 'review') continue;
      if (recipients && !recipients.has(identity.userId)) continue;
      try {
        socket.send(message);
        sent++;
      } catch {
        this.#close(socket, 1011, 'Sync connection unavailable');
      }
    }
    await this.#scheduleExpiry();
    return { sent };
  }

  async invalidateReview({ scopeId, cursor, version, userIds } = {}) {
    if (typeof scopeId !== 'string' || !UUID.test(scopeId) || !Number.isSafeInteger(cursor) || cursor < 0 ||
        !Number.isSafeInteger(version) || version < 0) throw new TypeError('Invalid review sync scope');
    const recipients = userScope(userIds);
    const canonicalScope = scopeId.toLowerCase();
    const message = JSON.stringify({ type: 'invalidate', area: 'review', scope_id: canonicalScope, cursor, version });
    let sent = 0;
    for (const { socket, identity } of this.#liveSockets()) {
      if (identity.area !== 'review' || identity.scopeId !== canonicalScope) continue;
      if (recipients && !recipients.has(identity.userId)) continue;
      try {
        socket.send(message);
        sent++;
      } catch {
        this.#close(socket, 1011, 'Sync connection unavailable');
      }
    }
    await this.#scheduleExpiry();
    return { sent };
  }

  async disconnect({ userIds, sessionId } = {}) {
    const recipients = userScope(userIds);
    if (sessionId !== undefined && (typeof sessionId !== 'string' || !UUID.test(sessionId))) {
      throw new TypeError('Invalid sync session scope');
    }
    if (recipients === null && sessionId === undefined) throw new TypeError('A disconnect scope is required');
    const selectedSession = sessionId?.toLowerCase();
    let closed = 0;
    for (const { socket, identity } of this.#liveSockets()) {
      if (recipients && !recipients.has(identity.userId)) continue;
      if (selectedSession && identity.sessionId !== selectedSession) continue;
      this.#close(socket, 4003, 'Sync session revoked');
      closed++;
    }
    await this.#scheduleExpiry();
    return { closed };
  }

  async issueHubLaunch({ actorId, taskId, entry, href } = {}) {
    const taskScope = typeof taskId === 'string' && HUB_TASK_ID.test(taskId) && entry === undefined;
    const entryScope = taskId === undefined && entry === 'personal-tasks' && href === '/';
    if (typeof actorId !== 'string' || !UUID.test(actorId) || !(taskScope || entryScope)) {
      throw new TypeError('Invalid Hub launch scope');
    }
    const destination = launchHref(href);
    const now = Date.now();
    const active = await this.#purgeHubLaunches(now);
    if (active.count >= MAX_HUB_LAUNCHES) throw new TypeError('Too many Hub launch records');
    let code;
    for (let attempt = 0; attempt < 4; attempt++) {
      const candidate = launchCode();
      if (!await this.ctx.storage.get(HUB_LAUNCH_PREFIX + candidate)) { code = candidate; break; }
    }
    if (!code) throw new Error('Hub launch code unavailable');
    const expiresAt = now + HUB_LAUNCH_TTL_MS;
    await this.ctx.storage.put(HUB_LAUNCH_PREFIX + code, {
      actorId: actorId.toLowerCase(), ...(taskScope ? { taskId } : { entry }), href: destination, expiresAt,
    });
    await this.#scheduleExpiry();
    return { code, expiresAt };
  }

  async peekHubLaunch({ code } = {}) {
    if (typeof code !== 'string' || !HUB_LAUNCH_CODE.test(code)) throw new TypeError('Invalid Hub launch code');
    const key = HUB_LAUNCH_PREFIX + code;
    const value = await this.ctx.storage.get(key);
    if (!this.#validHubLaunch(value) || value.expiresAt <= Date.now()) {
      if (value !== undefined) await this.ctx.storage.delete(key);
      await this.#scheduleExpiry();
      return null;
    }
    return value;
  }

  async consumeHubLaunch({ code, actorId, taskId, entry } = {}) {
    if (typeof code !== 'string' || !HUB_LAUNCH_CODE.test(code) || typeof actorId !== 'string' || !UUID.test(actorId) ||
        !((typeof taskId === 'string' && HUB_TASK_ID.test(taskId) && entry === undefined) ||
          (taskId === undefined && entry === 'personal-tasks'))) throw new TypeError('Invalid Hub launch redemption');
    const key = HUB_LAUNCH_PREFIX + code;
    const value = await this.ctx.storage.get(key);
    if (!this.#validHubLaunch(value) || value.expiresAt <= Date.now()) {
      if (value !== undefined) await this.ctx.storage.delete(key);
      await this.#scheduleExpiry();
      return { ok: false, reason: 'not_found' };
    }
    if (value.actorId !== actorId.toLowerCase()) return { ok: false, reason: 'identity_mismatch' };
    if (value.taskId !== taskId || value.entry !== entry) return { ok: false, reason: 'task_mismatch' };
    await this.ctx.storage.delete(key);
    await this.#scheduleExpiry();
    return { ok: true, href: value.href };
  }

  // Called only by the authenticated Worker on a new `sso:` + random-handle
  // object. No browser can address this RPC binding, and no bearer is stored.
  async putTransaction(value) {
    const now = Date.now();
    if (!validTransaction(value) || value.expiresAt <= now || value.expiresAt > now + SSO_MAX_TRANSACTION_MS) {
      throw new TypeError('Invalid SSO transaction');
    }
    await this.ctx.storage.transaction(async storage => {
      if (await storage.get(SSO_TRANSACTION_KEY)) throw new TypeError('SSO transaction already exists');
      await storage.put(SSO_TRANSACTION_KEY, value);
    });
    await this.#scheduleExpiry();
  }

  async takeTransaction(state) {
    const validState = typeof state === 'string' && SSO_SECRET.test(state);
    const value = await this.ctx.storage.transaction(async storage => {
      const saved = await storage.get(SSO_TRANSACTION_KEY);
      if (!validTransaction(saved) || saved.expiresAt <= Date.now()) return null;
      // Burn even on a state mismatch, and retain no PKCE material in the tombstone.
      await storage.put(SSO_TRANSACTION_KEY, { spent: true, expiresAt: saved.expiresAt });
      return validState && saved.state === state ? saved : null;
    });
    await this.#scheduleExpiry();
    return value;
  }

  async putSession(value) {
    const now = Date.now();
    const expiry = sessionExpiry(value?.expiresAt);
    if (!validSession(value) || expiry <= now || expiry > now + SSO_MAX_SESSION_MS) {
      throw new TypeError('Invalid SSO session');
    }
    await this.ctx.storage.transaction(async storage => {
      if (await storage.get(SSO_SESSION_KEY)) throw new TypeError('SSO session already exists');
      await storage.put(SSO_SESSION_KEY, value);
    });
    await this.#scheduleExpiry();
  }

  async getSession() {
    const value = await this.ctx.storage.get(SSO_SESSION_KEY);
    if (!validSession(value) || sessionExpiry(value.expiresAt) <= Date.now()) {
      await this.#scheduleExpiry();
      return null;
    }
    return value;
  }

  async deleteSession() {
    await this.ctx.storage.transaction(async storage => {
      const saved = await storage.get(SSO_SESSION_KEY);
      if (validSession(saved)) await storage.put(SSO_SESSION_KEY, { spent: true, expiresAt: saved.expiresAt });
    });
    await this.#scheduleExpiry();
  }

  async alarm() {
    // Scan hibernation attachments rather than in-memory maps so this works
    // after the runtime evicts and reconstructs the object.
    this.#liveSockets();
    await this.#scheduleExpiry();
  }

  async webSocketMessage(socket) {
    // Exact 'ping' frames are handled by the hibernation auto-response above.
    // All application messages from clients are forbidden, including publishes.
    this.#close(socket, 1008, 'Client publishing is not allowed');
    await this.#scheduleExpiry();
  }

  async webSocketClose(socket) {
    // A closing peer can still need the reciprocal Close frame. Do not apply
    // the OPEN-only guard used when initiating a server-side close here.
    try { socket.close(1000, 'Sync connection closed'); } catch { /* Already closed. */ }
    await this.#scheduleExpiry();
  }

  async webSocketError(socket) {
    this.#close(socket, 1011, 'Sync connection unavailable');
    await this.#scheduleExpiry();
  }

  #close(socket, code, reason) {
    if (socket.readyState !== 1) return;
    // Persist logical retirement before asking the transport to close. Runtime
    // close/hibernation delays must never make a revoked connection live again.
    try {
      socket.serializeAttachment({ ...socket.deserializeAttachment(), terminated: true });
    } catch { /* A disconnected socket cannot receive more messages. */ }
    try { socket.close(code, reason); } catch { /* The peer already disconnected. */ }
  }

  #liveSockets() {
    const result = [];
    const now = Date.now();
    for (const socket of this.ctx.getWebSockets()) {
      if (socket.readyState !== 1) continue;
      let identity;
      try { identity = socket.deserializeAttachment(); } catch { /* Invalid attachment fails closed. */ }
      if (identity?.terminated) continue;
      const validScope = identity?.area === undefined && identity?.scopeId === undefined ||
        identity?.area === 'review' && UUID.test(identity?.scopeId || '');
      if (!identity || !UUID.test(identity.userId || '') || !UUID.test(identity.sessionId || '') || !validScope ||
          !Number.isSafeInteger(identity.expiresAt) || identity.expiresAt <= now) {
        this.#close(socket, 4001, 'Sync session expired');
      } else {
        result.push({ socket, identity });
      }
    }
    return result;
  }

  #validHubLaunch(value) {
    return value && typeof value === 'object' && UUID.test(value.actorId || '') &&
      ((HUB_TASK_ID.test(value.taskId || '') && value.entry === undefined) ||
       (value.taskId === undefined && value.entry === 'personal-tasks' && value.href === '/')) &&
      Number.isSafeInteger(value.expiresAt) && value.expiresAt > 0 && (() => {
        try { return launchHref(value.href) === value.href; } catch { return false; }
      })();
  }

  async #purgeHubLaunches(now = Date.now()) {
    const records = await this.ctx.storage.list({ prefix: HUB_LAUNCH_PREFIX, limit: MAX_HUB_LAUNCHES });
    let count = 0;
    let next = null;
    const expired = [];
    for (const [key, value] of records) {
      if (!this.#validHubLaunch(value) || value.expiresAt <= now) expired.push(key);
      else {
        count++;
        next = next === null ? value.expiresAt : Math.min(next, value.expiresAt);
      }
    }
    if (expired.length) await this.ctx.storage.delete(expired);
    return { count, next };
  }

  async #scheduleExpiry() {
    const expires = this.#liveSockets().map(({ identity }) => identity.expiresAt);
    const launches = await this.#purgeHubLaunches();
    if (launches.next !== null) expires.push(launches.next);
    const now = Date.now();
    for (const key of [SSO_TRANSACTION_KEY, SSO_SESSION_KEY]) {
      const value = await this.ctx.storage.get(key);
      if (value === undefined) continue;
      const tombstone = exactKeys(value, ['spent', 'expiresAt']) && value.spent === true;
      const valid = key === SSO_TRANSACTION_KEY ? validTransaction(value) : validSession(value);
      const expiry = key === SSO_TRANSACTION_KEY ? value.expiresAt : sessionExpiry(value.expiresAt);
      if ((!valid && !tombstone) || !Number.isSafeInteger(expiry) || expiry <= now) {
        await this.ctx.storage.delete(key);
      } else expires.push(expiry);
    }
    const next = expires.length ? Math.min(...expires) : null;
    const current = await this.ctx.storage.getAlarm();
    if (next === current) return;
    if (next === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(next);
  }
}

