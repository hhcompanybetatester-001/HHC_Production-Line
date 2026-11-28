import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspectRangeResponse, inspectReviewShell, runVideoReviewUatCheck, validateVideoReviewUatConfig } from '../tools/check-video-review-uat.mjs';

const valid = {
  REVIEW_UAT_ORIGIN: 'https://uat.hamhang.local',
  REVIEW_MEDIA_AGENT_ORIGIN: 'https://media.uat.hamhang.local:9443',
  REVIEW_MEDIA_TICKET_KEY: 'ticket-secret-'.repeat(4),
  REVIEW_AGENT_MESSAGE_KEY: 'agent-secret-'.repeat(4),
  REVIEW_MEDIA_DATA_DIR: 'D:/hamhang-review-media',
  REVIEW_MEDIA_TLS_KEY: 'C:/secure/media.key',
  REVIEW_MEDIA_TLS_CERT: 'C:/secure/media.crt',
  SETUP_WORKER_KEY: 'a'.repeat(64),
  REVIEW_CLEANUP_TOKEN: 'b'.repeat(64),
};

test('LAN UAT checker rejects unsafe origins, reused secrets, and incomplete durable/TLS configuration', () => {
  assert.deepEqual(validateVideoReviewUatConfig(valid), []);
  const errors = validateVideoReviewUatConfig({ ...valid, REVIEW_UAT_ORIGIN: 'http://192.168.1.4', REVIEW_AGENT_MESSAGE_KEY: valid.REVIEW_MEDIA_TICKET_KEY, REVIEW_MEDIA_TLS_CERT: '' });
  assert(errors.includes('REVIEW_UAT_ORIGIN must be an HTTPS origin'));
  assert(errors.includes('ticket and Agent message secrets must be different'));
  assert(errors.includes('REVIEW_MEDIA_TLS_CERT is required'));
  assert(validateVideoReviewUatConfig({
    ...valid,
    REVIEW_MEDIA_TICKET_KEY: 'use-a-different-random-secret-with-at-least-32-characters',
  }).some(error => error.includes('placeholder')));
});

test('checker recognizes the authenticated Review shell contract and exact byte-range playback', async () => {
  const shell = new Response('<main id="review-app"><video id="review-video"></video><ol id="review-threads"></ol></main>', {
    status: 200, headers: { 'content-type': 'text/html; charset=utf-8' },
  });
  assert.deepEqual(await inspectReviewShell(shell), { status: 200, app: true, video: true, threads: true });
  const range = new Response(new Uint8Array([1]), { status: 206, headers: {
    'accept-ranges': 'bytes', 'content-range': 'bytes 0-0/1024', 'content-length': '1', 'content-type': 'video/mp4',
  } });
  assert.deepEqual(await inspectRangeResponse(range), { status: 206, contentRange: 'bytes 0-0/1024', length: 1, byteVerified: true });
  await assert.rejects(inspectRangeResponse(new Response(null, { status: 200 })), /range_playback_invalid/);
});

test('infrastructure-only checks cannot report certified end-to-end readiness', async () => {
  const result = await runVideoReviewUatCheck({ env: valid, fetchImpl: async address => {
    const url = new URL(address);
    if (url.pathname === '/api/health') return Response.json({ environment: 'UAT', configured: true });
    if (url.pathname === '/review.html') return new Response('<main id="review-app"><video id="review-video"></video><ol id="review-threads"></ol></main>', {
      headers: { 'content-type': 'text/html' },
    });
    if (url.pathname === '/healthz') return Response.json({ ok: true, service: 'hamhang-review-media-agent' });
    throw new Error('unexpected URL ' + address);
  } });
  assert.equal(result.ok, false);
  assert.equal(result.checks.at(-1).name, 'authenticated-flow');
});

test('certified smoke observes a second client and proves blocking approval is rejected', async () => {
  const scopeId = '10000000-0000-4000-8000-000000000001';
  const env = {
    ...valid,
    REVIEW_UAT_SCOPE_ID: scopeId,
    REVIEW_UAT_COOKIE: 'reviewer=session-one',
    REVIEW_UAT_OBSERVER_COOKIE: 'editor=session-two',
    REVIEW_UAT_SMOKE_MUTATE: 'true',
  };
  let commentId;
  const fetchImpl = async (address, options = {}) => {
    const url = new URL(address);
    if (url.pathname === '/api/health') return Response.json({ environment: 'UAT', configured: true });
    if (url.pathname === '/review.html') return new Response('<main id="review-app"><video id="review-video"></video><ol id="review-threads"></ol></main>', {
      headers: { 'content-type': 'text/html' },
    });
    if (url.pathname === '/healthz') return Response.json({ ok: true, service: 'hamhang-review-media-agent' });
    if (url.pathname === '/api/me') return Response.json({ user_id: options.headers.cookie.startsWith('reviewer=')
      ? '10000000-0000-4000-8000-000000000010' : '10000000-0000-4000-8000-000000000011' });
    if (url.pathname === `/api/review/scopes/${scopeId}`) return Response.json({
      scope: { id: scopeId, version: 1, event_cursor: 10 }, capabilities: { create_root: true, decide: true }, decision: { slot_id: scopeId },
    });
    if (url.pathname.endsWith('/media-ticket')) return Response.json({ agent_origin: valid.REVIEW_MEDIA_AGENT_ORIGIN, artifact_id: scopeId, ticket: 'signed' });
    if (url.pathname.endsWith('/session')) return Response.json({ url: `${valid.REVIEW_MEDIA_AGENT_ORIGIN}/v1/playback/opaque`, expires_at: 2_000_000_000 });
    if (url.pathname.endsWith('/v1/playback/opaque')) return new Response(new Uint8Array([1]), { status: 206, headers: {
      'accept-ranges': 'bytes', 'content-range': 'bytes 0-0/10', 'content-length': '1',
    } });
    if (url.pathname.endsWith('/hydrate')) return Response.json({ comments: [{ id: commentId, deleted_at: null }] });
    if (url.pathname.endsWith('/mutations')) {
      const body = JSON.parse(options.body);
      if (body.operation === 'root') { commentId = body.payload.id; return Response.json({ scope_version: 2, event_cursor: 11, result: { comment: body.payload } }); }
      return Response.json({ scope_version: 3, event_cursor: 12, result: { comment: { id: commentId, deleted_at: 'now' } } });
    }
    if (url.pathname.endsWith('/delta')) return Response.json({ events: [{ cursor: 11, type: 'comment_created', comment_id: commentId }] });
    if (url.pathname.endsWith('/decision')) return Response.json({
      error: 'review_invalid', details: [{ field: 'review_comments', message: 'Complete blockers' }],
    }, { status: 400 });
    throw new Error('unexpected URL ' + address);
  };
  const result = await runVideoReviewUatCheck({ env, fetchImpl, observeImpl: async ({ scopeId: observedScope, trigger }) => ({
    result: await trigger(), notice: { type: 'invalidate', area: 'review', scope_id: observedScope, cursor: 11, version: 2 },
  }) });
  assert.equal(result.ok, true);
  assert(result.checks.some(check => check.name === 'cross-client-invalidation' && check.ok));
  assert(result.checks.some(check => check.name === 'blocking-approval-guard' && check.ok));
});
