const encoder = new TextEncoder();
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const digest = /^[a-f0-9]{64}$/;
const signature = /^[A-Za-z0-9_-]{43}$/;
const actions = new Set(['upload', 'stream', 'poster', 'download', 'delete']);
const maximumTicketSeconds = 15 * 60;
const maximumMediaBytes = 2 * 1024 * 1024 * 1024;
const maximumAgentMessageBytes = 64 * 1024;

export class MediaProtocolError extends Error {
  constructor(code) {
    super(code);
    this.name = 'MediaProtocolError';
    this.code = code;
  }
}

function fail(code) {
  throw new MediaProtocolError(code);
}

function stable(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stable(value[key])).join(',') + '}';
  }
  fail('protocol_value_invalid');
}

function base64url(bytes) {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function unbase64url(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) fail('media_ticket_invalid');
  const padding = '='.repeat((4 - value.length % 4) % 4);
  let binary;
  try { binary = atob(value.replace(/-/g, '+').replace(/_/g, '/') + padding); } catch { fail('media_ticket_invalid'); }
  return Uint8Array.from(binary, character => character.charCodeAt(0));
}

function secret(env, name, code) {
  const value = env?.[name];
  if (typeof value !== 'string' || encoder.encode(value).byteLength < 32) fail(code);
  return value;
}

async function hmac(key, bytes, operation = 'sign', supplied) {
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    encoder.encode(key),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    [operation],
  );
  if (operation === 'verify') return crypto.subtle.verify('HMAC', cryptoKey, supplied, bytes);
  return new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, bytes));
}

function ticketClaims(value, now, signing) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('media_ticket_claims');
  const claims = signing ? { ...value, v: 1, aud: 'hamhang-lan-media' } : { ...value };
  if (claims.v !== 1 || claims.aud !== 'hamhang-lan-media' || !actions.has(claims.action) || !uuid.test(claims.nonce ?? '') || !uuid.test(claims.artifact_id ?? '') ||
      !uuid.test(claims.project_id ?? '') || !uuid.test(claims.stage_id ?? '') ||
      !Number.isSafeInteger(claims.exp) || (signing && (claims.exp < now || claims.exp > now + maximumTicketSeconds)) ||
      !Number.isSafeInteger(claims.max_bytes) || claims.max_bytes < 1 || claims.max_bytes > maximumMediaBytes) fail('media_ticket_claims');
  if (claims.action === 'upload') {
    if (claims.scope_id !== null || claims.submission_id !== null || claims.round_id !== null || claims.revision_number !== null || claims.sha256 !== null) {
      fail('media_ticket_claims');
    }
  } else if (!uuid.test(claims.scope_id ?? '') || !uuid.test(claims.submission_id ?? '') ||
      !uuid.test(claims.round_id ?? '') || !Number.isSafeInteger(claims.revision_number) || claims.revision_number < 1 || !digest.test(claims.sha256 ?? '')) {
    fail('media_ticket_claims');
  }
  return claims;
}

export async function signMediaTicket(env, claims, { now = Math.floor(Date.now() / 1000) } = {}) {
  const key = secret(env, 'REVIEW_MEDIA_TICKET_KEY', 'media_ticket_not_configured');
  const normalized = ticketClaims(claims, now, true);
  const payload = base64url(encoder.encode(stable(normalized)));
  const signed = await hmac(key, encoder.encode(payload));
  return payload + '.' + base64url(signed);
}

export async function verifyMediaTicket(env, token, expected = {}) {
  const key = secret(env, 'REVIEW_MEDIA_TICKET_KEY', 'media_ticket_not_configured');
  if (typeof token !== 'string' || token.length > 4096) fail('media_ticket_invalid');
  const parts = token.split('.');
  if (parts.length !== 2 || !signature.test(parts[1])) fail('media_ticket_invalid');
  const supplied = unbase64url(parts[1]);
  if (!await hmac(key, encoder.encode(parts[0]), 'verify', supplied)) fail('media_ticket_invalid');
  let parsed;
  try { parsed = JSON.parse(new TextDecoder().decode(unbase64url(parts[0]))); } catch { fail('media_ticket_invalid'); }
  const now = expected.now ?? Math.floor(Date.now() / 1000);
  const claims = ticketClaims(parsed, now, false);
  if (now > claims.exp) fail('media_ticket_expired');
  for (const [name, value] of Object.entries(expected)) {
    if (name !== 'now' && value !== undefined && claims[name] !== value) fail('media_ticket_scope');
  }
  return claims;
}

function agentBody(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('agent_message_invalid');
  const encoded = stable(value);
  if (encoder.encode(encoded).byteLength > maximumAgentMessageBytes) fail('agent_message_invalid');
  let clone;
  try { clone = JSON.parse(encoded); } catch { fail('agent_message_invalid'); }
  return { clone, encoded };
}

export async function signAgentMessage(env, body) {
  const key = secret(env, 'REVIEW_AGENT_MESSAGE_KEY', 'agent_message_not_configured');
  const { clone, encoded } = agentBody(body);
  return { body: clone, signature: base64url(await hmac(key, encoder.encode(encoded))) };
}

export async function verifyAgentMessage(env, envelope, {
  now = Math.floor(Date.now() / 1000),
  allowExpired = false,
} = {}) {
  const key = secret(env, 'REVIEW_AGENT_MESSAGE_KEY', 'agent_message_not_configured');
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope) || !signature.test(envelope.signature ?? '')) {
    fail('agent_message_invalid');
  }
  const { clone, encoded } = agentBody(envelope.body);
  const supplied = unbase64url(envelope.signature);
  if (!await hmac(key, encoder.encode(encoded), 'verify', supplied)) fail('agent_message_invalid');
  if (Number.isSafeInteger(clone.expires_at) && now > clone.expires_at && !allowExpired) fail('agent_message_expired');
  return clone;
}
