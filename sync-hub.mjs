import { DurableObject } from 'cloudflare:workers';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED_AREAS = new Set(['planner', 'tasks']);
const MAX_ROOM_SOCKETS = 256;
const MAX_USER_SOCKETS = 16;
const MAX_SESSION_SOCKETS = 8;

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

  async #scheduleExpiry() {
    const expires = this.#liveSockets().map(({ identity }) => identity.expiresAt);
    const next = expires.length ? Math.min(...expires) : null;
    const current = await this.ctx.storage.getAlarm();
    if (next === current) return;
    if (next === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(next);
  }
}

