import { pathToFileURL } from 'node:url';
import { createHash, randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const required = ['REVIEW_UAT_ORIGIN', 'REVIEW_MEDIA_AGENT_ORIGIN', 'REVIEW_MEDIA_TICKET_KEY', 'REVIEW_AGENT_MESSAGE_KEY',
  'REVIEW_MEDIA_DATA_DIR', 'REVIEW_MEDIA_TLS_KEY', 'REVIEW_MEDIA_TLS_CERT', 'SETUP_WORKER_KEY', 'REVIEW_CLEANUP_TOKEN'];
const secretNames = ['REVIEW_MEDIA_TICKET_KEY', 'REVIEW_AGENT_MESSAGE_KEY', 'SETUP_WORKER_KEY', 'REVIEW_CLEANUP_TOKEN'];
const placeholder = /^(?:use-|copy-|change-|replace-|example|placeholder)/i;

function exactOrigin(value, { agent = false } = {}) {
  try {
    const url = new URL(value);
    const localHttp = !agent && url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname);
    return (url.protocol === 'https:' || localHttp) && url.origin === value;
  } catch { return false; }
}

export function validateVideoReviewUatConfig(env) {
  const errors = [];
  for (const name of required) if (!String(env[name] ?? '').trim()) errors.push(`${name} is required`);
  if (env.REVIEW_UAT_ORIGIN && !exactOrigin(env.REVIEW_UAT_ORIGIN)) errors.push('REVIEW_UAT_ORIGIN must be an HTTPS origin');
  if (env.REVIEW_MEDIA_AGENT_ORIGIN && !exactOrigin(env.REVIEW_MEDIA_AGENT_ORIGIN, { agent: true })) errors.push('REVIEW_MEDIA_AGENT_ORIGIN must be an HTTPS origin');
  if (Buffer.byteLength(env.REVIEW_MEDIA_TICKET_KEY ?? '') < 32) errors.push('REVIEW_MEDIA_TICKET_KEY must be at least 32 bytes');
  if (Buffer.byteLength(env.REVIEW_AGENT_MESSAGE_KEY ?? '') < 32) errors.push('REVIEW_AGENT_MESSAGE_KEY must be at least 32 bytes');
  if (env.REVIEW_MEDIA_TICKET_KEY && env.REVIEW_MEDIA_TICKET_KEY === env.REVIEW_AGENT_MESSAGE_KEY) errors.push('ticket and Agent message secrets must be different');
  for (const name of secretNames) if (placeholder.test(String(env[name] ?? '').trim())) errors.push(`${name} still contains an example placeholder`);
  for (const name of ['SETUP_WORKER_KEY', 'REVIEW_CLEANUP_TOKEN']) {
    if (env[name] && !/^[a-f0-9]{64}$/.test(env[name])) errors.push(`${name} must be exactly 64 lowercase hexadecimal characters`);
  }
  return [...new Set(errors)];
}

export async function inspectReviewShell(response) {
  const body = await response.text();
  const result = { status: response.status, app: /id=["']review-app["']/.test(body), video: /id=["']review-video["']/.test(body), threads: /id=["']review-threads["']/.test(body) };
  if (response.status !== 200 || !String(response.headers.get('content-type')).startsWith('text/html') || !result.app || !result.video || !result.threads) {
    throw new Error('review_shell_invalid');
  }
  return result;
}

export async function inspectRangeResponse(response) {
  const contentRange = response.headers.get('content-range');
  const length = Number(response.headers.get('content-length'));
  if (response.status !== 206 || response.headers.get('accept-ranges') !== 'bytes' || !/^bytes 0-0\/\d+$/.test(contentRange ?? '') || length !== 1) {
    throw new Error('range_playback_invalid');
  }
  const body = new Uint8Array(await response.arrayBuffer());
  if (body.byteLength !== 1) throw new Error('range_playback_invalid');
  return { status: response.status, contentRange, length, byteVerified: true };
}

async function expectJson(response, label) {
  let value; try { value = await response.json(); } catch { throw new Error(`${label}_invalid_json`); }
  if (!response.ok) throw new Error(`${label}_http_${response.status}`);
  return value;
}

function maskedFrame(text, opcode = 1) {
  const payload = Buffer.from(text);
  if (payload.length > 125) throw new Error('websocket_probe_frame_too_large');
  const mask = randomBytes(4);
  const frame = Buffer.alloc(6 + payload.length);
  frame[0] = 0x80 | opcode;
  frame[1] = 0x80 | payload.length;
  mask.copy(frame, 2);
  for (let index = 0; index < payload.length; index += 1) frame[6 + index] = payload[index] ^ mask[index % 4];
  return frame;
}

export function observeReviewInvalidation({ origin, scopeId, cookie, trigger, timeoutMs = 10_000 }) {
  return new Promise((resolve, reject) => {
    const url = new URL('/api/sync', origin);
    url.searchParams.set('area', 'review');
    url.searchParams.set('scope', scopeId);
    const key = randomBytes(16).toString('base64');
    const requester = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const triggerController = new AbortController();
    let request; let socket; let buffer = Buffer.alloc(0); let notice; let triggerResult; let triggerFinished = false; let settled = false;
    const timer = setTimeout(() => finish(new Error('cross_client_invalidation_timeout')), timeoutMs);
    const finish = error => {
      if (settled) return;
      if (!error && (!notice || !triggerFinished)) return;
      settled = true; clearTimeout(timer); triggerController.abort(); socket?.destroy(); request?.destroy();
      if (error) reject(error); else resolve({ notice, result: triggerResult });
    };
    request = requester(url, { headers: {
      connection: 'Upgrade', upgrade: 'websocket', origin, cookie,
      'sec-websocket-key': key, 'sec-websocket-version': '13',
    } });
    request.once('response', response => finish(new Error(`review_websocket_http_${response.statusCode}`)));
    request.once('error', finish);
    request.once('upgrade', (response, upgraded, head) => {
      if (settled) { upgraded.destroy(); return; }
      socket = upgraded;
      const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      if (response.statusCode !== 101 || response.headers['sec-websocket-accept'] !== accept) {
        finish(new Error('review_websocket_handshake_invalid')); return;
      }
      const consume = chunk => {
        buffer = Buffer.concat([buffer, chunk]);
        while (buffer.length >= 2) {
          const opcode = buffer[0] & 0x0f;
          let length = buffer[1] & 0x7f; let offset = 2;
          if (length === 126) {
            if (buffer.length < 4) return;
            length = buffer.readUInt16BE(2); offset = 4;
          }
          if (length === 127 || length > 1024 || buffer.length < offset + length) return;
          const payload = buffer.subarray(offset, offset + length);
          buffer = buffer.subarray(offset + length);
          if (opcode === 9) { socket.write(maskedFrame(payload.toString(), 10)); continue; }
          if (opcode !== 1) continue;
          let value; try { value = JSON.parse(payload.toString('utf8')); } catch { continue; }
          if (value?.type === 'invalidate' && value.area === 'review' && value.scope_id === scopeId &&
              Number.isSafeInteger(value.cursor) && Number.isSafeInteger(value.version)) {
            notice = value; finish();
          }
        }
      };
      socket.on('data', consume); socket.once('error', finish); socket.once('close', () => finish(new Error('review_websocket_closed')));
      if (head.length) consume(head);
      socket.write(maskedFrame('ping'));
      Promise.resolve().then(() => settled ? undefined : trigger(triggerController.signal)).then(result => {
        if (settled) return;
        triggerResult = result; triggerFinished = true; finish();
      }, finish);
    });
    request.end();
  });
}

async function cleanupSmokeComment({ fetchImpl, origin, scopeId, commentId, headers }) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const hydratedResponse = await fetchImpl(`${origin}/api/review/scopes/${scopeId}/hydrate`, {
      method: 'POST', headers, body: JSON.stringify({ ids: [commentId] }),
    });
    if (!hydratedResponse.ok) {
      if ([400, 403, 404].includes(hydratedResponse.status)) {
        await new Promise(resolve => setTimeout(resolve, 1000));
        continue;
      }
      throw new Error(`comment_cleanup_hydrate_http_${hydratedResponse.status}`);
    }
    const hydrated = await hydratedResponse.json();
    if (hydrated.comments?.[0]?.deleted_at) return;
    const latest = await expectJson(await fetchImpl(`${origin}/api/review/scopes/${scopeId}?limit=1&replies=0`, {
      headers,
    }), 'comment_cleanup_snapshot');
    const deletion = await fetchImpl(`${origin}/api/review/scopes/${scopeId}/mutations`, {
      method: 'POST', headers, body: JSON.stringify({
        version: latest.scope.version, operation: 'delete', request_id: crypto.randomUUID(), payload: { comment_id: commentId },
      }),
    });
    if (deletion.ok) return;
    if (deletion.status !== 409) throw new Error(`comment_cleanup_http_${deletion.status}`);
  }
  const finalHydration = await fetchImpl(`${origin}/api/review/scopes/${scopeId}/hydrate`, {
    method: 'POST', headers, body: JSON.stringify({ ids: [commentId] }),
  });
  if ([400, 403, 404].includes(finalHydration.status)) return;
  throw new Error('comment_cleanup_conflict');
}

export async function runVideoReviewUatCheck({ env = process.env, fetchImpl = fetch, observeImpl = observeReviewInvalidation } = {}) {
  const errors = validateVideoReviewUatConfig(env);
  if (errors.length) throw new Error(`configuration_invalid: ${errors.join('; ')}`);
  const checks = [];
  const origin = env.REVIEW_UAT_ORIGIN;
  const agent = env.REVIEW_MEDIA_AGENT_ORIGIN;
  const health = await expectJson(await fetchImpl(`${origin}/api/health`, { headers: { origin } }), 'worker_health');
  if (health.environment !== 'UAT' || health.configured !== true) throw new Error('worker_health_not_ready');
  checks.push({ name: 'worker', ok: true, environment: health.environment });
  checks.push({ name: 'review-shell', ok: true, ...await inspectReviewShell(await fetchImpl(`${origin}/review.html`, { headers: { origin } })) });
  const agentHealth = await expectJson(await fetchImpl(`${agent}/healthz`, { headers: { origin } }), 'agent_health');
  if (agentHealth.ok !== true || agentHealth.service !== 'hamhang-review-media-agent') throw new Error('agent_health_not_ready');
  checks.push({ name: 'media-agent', ok: true });

  const scopeId = env.REVIEW_UAT_SCOPE_ID;
  const cookie = env.REVIEW_UAT_COOKIE;
  if (scopeId || cookie) {
    if (!uuid.test(scopeId ?? '') || !cookie) throw new Error('authenticated_smoke_requires_REVIEW_UAT_SCOPE_ID_and_REVIEW_UAT_COOKIE');
    const browserHeaders = { origin, cookie, 'content-type': 'application/json' };
    const snapshot = await expectJson(await fetchImpl(`${origin}/api/review/scopes/${scopeId}?limit=1&replies=0`, { headers: browserHeaders }), 'review_snapshot');
    if (snapshot.scope?.id !== scopeId) throw new Error('review_scope_mismatch');
    const ticket = await expectJson(await fetchImpl(`${origin}/api/review/scopes/${scopeId}/media-ticket`, {
      method: 'POST', headers: browserHeaders, body: JSON.stringify({ action: 'stream' }),
    }), 'media_ticket');
    const session = await expectJson(await fetchImpl(`${ticket.agent_origin}/v1/media/${ticket.artifact_id}/session`, {
      method: 'POST', headers: { origin, authorization: `Bearer ${ticket.ticket}` },
    }), 'media_session');
    const ranged = await fetchImpl(session.url, { headers: { origin, range: 'bytes=0-0' } });
    checks.push({ name: 'authenticated-range', ok: true, ...await inspectRangeResponse(ranged) });

    if (env.REVIEW_UAT_SMOKE_MUTATE === 'true') {
      const observerCookie = env.REVIEW_UAT_OBSERVER_COOKIE;
      if (!observerCookie || observerCookie === cookie) throw new Error('certified_smoke_requires_a_distinct_REVIEW_UAT_OBSERVER_COOKIE');
      const reviewerIdentity = await expectJson(await fetchImpl(`${origin}/api/me`, { headers: { origin, cookie } }), 'reviewer_identity');
      const observerIdentity = await expectJson(await fetchImpl(`${origin}/api/me`, { headers: { origin, cookie: observerCookie } }), 'observer_identity');
      if (!uuid.test(reviewerIdentity.user_id ?? '') || !uuid.test(observerIdentity.user_id ?? '') || reviewerIdentity.user_id === observerIdentity.user_id) {
        throw new Error('certified_smoke_requires_two_distinct_users');
      }
      if (snapshot.capabilities?.create_root !== true || snapshot.capabilities?.decide !== true || !snapshot.decision) {
        throw new Error('certified_smoke_requires_current_reviewer_scope');
      }
      const commentId = crypto.randomUUID();
      let creationAttempted = false;
      try {
        const observed = await observeImpl({ origin, scopeId, cookie: observerCookie, trigger: async signal => {
          creationAttempted = true;
          const response = await fetchImpl(`${origin}/api/review/scopes/${scopeId}/mutations`, {
            method: 'POST', headers: browserHeaders, body: JSON.stringify({ version: snapshot.scope.version, operation: 'root', request_id: crypto.randomUUID(),
              payload: { id: commentId, body: `[UAT smoke] ${new Date().toISOString()}`, frame_ms: 0, frame_index: 0, blocking: true, annotation: null } }),
            signal,
          });
          if (!response.ok && response.status >= 400 && response.status < 500) creationAttempted = false;
          return expectJson(response, 'comment_mutation');
        } });
        const created = observed.result;
        const observerHeaders = { origin, cookie: observerCookie };
        const delta = await expectJson(await fetchImpl(`${origin}/api/review/scopes/${scopeId}/delta?after=${snapshot.scope.event_cursor}&limit=100`, {
          headers: observerHeaders,
        }), 'observer_delta');
        if (!delta.events?.some(event => event.comment_id === commentId && event.type === 'comment_created')) {
          throw new Error('cross_client_invalidation_missing');
        }
        if (observed.notice?.scope_id !== scopeId || observed.notice.cursor < created.event_cursor) throw new Error('cross_client_invalidation_invalid');
        checks.push({ name: 'cross-client-invalidation', ok: true });

        const approval = await fetchImpl(`${origin}/api/review/scopes/${scopeId}/decision`, {
          method: 'POST', headers: browserHeaders,
          body: JSON.stringify({ decision: 'approve', reason: '', request_id: crypto.randomUUID() }),
        });
        let approvalBody; try { approvalBody = await approval.json(); } catch { approvalBody = null; }
        if (approval.status !== 400 || approvalBody?.error !== 'review_invalid' ||
            !approvalBody.details?.some(detail => detail?.field === 'review_comments')) {
          throw new Error(`blocking_approval_guard_invalid_${approval.status}`);
        }
        checks.push({ name: 'blocking-approval-guard', ok: true });
      } finally {
        if (creationAttempted) await cleanupSmokeComment({ fetchImpl, origin, scopeId, commentId, headers: browserHeaders });
      }
      checks.push({ name: 'comment-mutation', ok: true, auditCommentId: commentId });
    }
    else checks.push({ name: 'certified-flow', ok: false, skipped: 'set REVIEW_UAT_SMOKE_MUTATE=true and a distinct observer cookie' });
  } else checks.push({ name: 'authenticated-flow', ok: false, skipped: 'set REVIEW_UAT_SCOPE_ID and REVIEW_UAT_COOKIE' });
  return { ok: checks.every(check => check.ok === true), checked_at: new Date().toISOString(), checks };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runVideoReviewUatCheck().then(result => {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    if (!result.ok) process.exitCode = 2;
  }).catch(error => {
    process.stderr.write(`Video Review UAT check failed: ${error.message}\n`); process.exitCode = 1;
  });
}
