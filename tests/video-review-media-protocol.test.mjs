import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  MediaProtocolError,
  signAgentMessage,
  signMediaTicket,
  verifyAgentMessage,
  verifyMediaTicket,
} from '../review-media-protocol.mjs';

const now = 1_795_884_000;
const env = {
  REVIEW_MEDIA_TICKET_KEY: 'ticket-secret-'.repeat(6),
  REVIEW_AGENT_MESSAGE_KEY: 'agent-secret-'.repeat(6),
};
const ids = {
  artifact_id: '10000000-0000-4000-8000-000000000001',
  project_id: '10000000-0000-4000-8000-000000000002',
  stage_id: '10000000-0000-4000-8000-000000000003',
  scope_id: '10000000-0000-4000-8000-000000000004',
  submission_id: '10000000-0000-4000-8000-000000000005',
  round_id: '10000000-0000-4000-8000-000000000006',
};

const ticketClaims = {
  ...ids,
  revision_number: 2,
  action: 'stream',
  nonce: '10000000-0000-4000-8000-000000000007',
  max_bytes: 2_000_000,
  sha256: 'a'.repeat(64),
  exp: now + 300,
};

const encode64 = bytes => Buffer.from(bytes).toString('base64url');

async function resignTicket(payload) {
  const encoded = encode64(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.REVIEW_MEDIA_TICKET_KEY), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return encoded + '.' + encode64(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(encoded))));
}

test('media tickets authenticate canonical claims and enforce audience, action and scope', async () => {
  const token = await signMediaTicket(env, ticketClaims, { now });
  const claims = await verifyMediaTicket(env, token, {
    now,
    action: 'stream',
    scope_id: ids.scope_id,
    artifact_id: ids.artifact_id,
  });
  assert.equal(claims.aud, 'hamhang-lan-media');
  assert.equal(claims.v, 1);
  assert.equal(claims.revision_number, 2);
  assert.equal(token, await signMediaTicket(env, { ...ticketClaims }, { now }));

  await assert.rejects(verifyMediaTicket(env, token, { now, action: 'download' }), error =>
    error instanceof MediaProtocolError && error.code === 'media_ticket_scope');
  await assert.rejects(verifyMediaTicket(env, token, { now, scope_id: ids.project_id }), error =>
    error instanceof MediaProtocolError && error.code === 'media_ticket_scope');
});

test('tampering, wrong secrets, malformed nonce and expiry are rejected at exact boundaries', async () => {
  const token = await signMediaTicket(env, ticketClaims, { now });
  const [payload, signature] = token.split('.');
  const tampered = payload.slice(0, -1) + (payload.at(-1) === 'A' ? 'B' : 'A') + '.' + signature;
  await assert.rejects(verifyMediaTicket(env, tampered, { now }), { code: 'media_ticket_invalid' });
  await assert.rejects(verifyMediaTicket({ ...env, REVIEW_MEDIA_TICKET_KEY: 'wrong-secret-'.repeat(6) }, token, { now }), { code: 'media_ticket_invalid' });
  const decoded = JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString());
  await assert.rejects(verifyMediaTicket(env, await resignTicket({ ...decoded, aud: 'another-service' }), { now }), { code: 'media_ticket_claims' });
  await assert.rejects(verifyMediaTicket(env, token, { now: now + 301 }), { code: 'media_ticket_expired' });
  assert.equal((await verifyMediaTicket(env, token, { now: now + 300 })).artifact_id, ids.artifact_id);
  await assert.rejects(signMediaTicket(env, { ...ticketClaims, nonce: 'predictable' }, { now }), { code: 'media_ticket_claims' });
  await assert.rejects(signMediaTicket(env, { ...ticketClaims, exp: now + 901 }, { now }), { code: 'media_ticket_claims' });
});

test('upload tickets permit a pre-submission scope but stream tickets require the complete tuple', async () => {
  const upload = await signMediaTicket(env, {
    artifact_id: ids.artifact_id,
    project_id: ids.project_id,
    stage_id: ids.stage_id,
    scope_id: null,
    submission_id: null,
    round_id: null,
    revision_number: null,
    action: 'upload',
    nonce: ticketClaims.nonce,
    max_bytes: 2_000_000,
    sha256: null,
    exp: now + 600,
  }, { now });
  assert.equal((await verifyMediaTicket(env, upload, { now, action: 'upload' })).scope_id, null);
  await assert.rejects(signMediaTicket(env, { ...ticketClaims, scope_id: null }, { now }), { code: 'media_ticket_claims' });
});

test('agent messages have stable canonical signatures and support an explicit expired acknowledgement path', async () => {
  const body = {
    kind: 'media_inspection',
    artifact_id: ids.artifact_id,
    commit_id: '10000000-0000-4000-8000-000000000008',
    issued_at: now,
    expires_at: now + 60,
    probe: { width: 1080, video_codec: 'h264' },
  };
  const envelope = await signAgentMessage(env, body);
  assert.deepEqual(await verifyAgentMessage(env, envelope, { now }), body);
  assert.deepEqual(envelope, await signAgentMessage(env, {
    probe: { video_codec: 'h264', width: 1080 },
    expires_at: now + 60,
    issued_at: now,
    commit_id: body.commit_id,
    artifact_id: body.artifact_id,
    kind: body.kind,
  }));
  await assert.rejects(verifyAgentMessage(env, envelope, { now: now + 61 }), { code: 'agent_message_expired' });
  assert.deepEqual(await verifyAgentMessage(env, envelope, { now: now + 61, allowExpired: true }), body);
  await assert.rejects(verifyAgentMessage(env, { ...envelope, signature: envelope.signature.slice(1) }, { now }), { code: 'agent_message_invalid' });
  await assert.rejects(verifyAgentMessage({ ...env, REVIEW_AGENT_MESSAGE_KEY: env.REVIEW_MEDIA_TICKET_KEY }, envelope, { now }), { code: 'agent_message_invalid' });
});
