import assert from 'node:assert/strict';
import test from 'node:test';
import { formatTimecode, markerPercent, normalizeReply, normalizeReview, normalizeThread, sortThreads, unresolvedThreads } from '../review-uat/review-model.js';

test('timecode keeps padded hours, minutes, seconds, and frames', () => {
  assert.equal(formatTimecode(0, 25), '00:00:00:00');
  assert.equal(formatTimecode(60_000, 25), '00:01:00:00');
  assert.equal(formatTimecode(3_600_000, 25), '01:00:00:00');
  assert.equal(formatTimecode(3_661_400, 25), '01:01:01:10');
});

test('nearest frame carries across a second and a minute', () => {
  assert.equal(formatTimecode(966, 30), '00:00:00:29');
  assert.equal(formatTimecode(990, 30), '00:00:01:00');
  assert.equal(formatTimecode(59_999, 24), '00:01:00:00');
});

const threads = [
  { id: 'later', atMs: 4000, createdAt: '2026-11-01T00:00:00.000Z', resolved: false },
  { id: 'tie-b', atMs: 1000, createdAt: '2026-11-05T00:00:00.000Z', resolved: true },
  { id: 'older', atMs: 1000, createdAt: '2026-11-02T00:00:00.000Z', resolved: false },
  { id: 'tie-a', atMs: 1000, createdAt: '2026-11-05T00:00:00.000Z', resolved: false },
];

test('thread ordering is chronological and stable without mutating input', () => {
  const sorted = sortThreads(Object.freeze([...threads]));
  assert.deepEqual(sorted.map(row => row.id), ['older', 'tie-b', 'tie-a', 'later']);
});

test('markers include only unresolved threads in timeline order', () => {
  assert.deepEqual(unresolvedThreads(threads).map(row => row.id), ['older', 'tie-a', 'later']);
  assert.deepEqual(unresolvedThreads([threads[1]]), []);
});

test('markers wait for a known positive duration', () => {
  for (const duration of [undefined, NaN, Infinity, 0, -10]) {
    assert.equal(markerPercent(1000, duration), null);
  }
});

test('marker positions use milliseconds and stay on the rail', () => {
  assert.equal(markerPercent(-200, 8000), 0);
  assert.equal(markerPercent(2000, 8000), 25);
  assert.equal(markerPercent(12_000, 8000), 100);
});

const date = '2026-11-27T00:00:00.000Z';
const asset = { key: 'sample-key', filename: 'proxy.mp4', size: 500, mediaUrl: '/api/review/media', lastModified: date };
const reply = { id: '10000000-0000-4000-8000-000000000001', body: 'Level checked.', author: 'Tester', createdAt: date };
const thread = { ...reply, id: '20000000-0000-4000-8000-000000000001', assetKey: asset.key, atMs: 1000, resolved: false, replies: [reply] };

test('normalization detaches the complete snapshot and sorts it without editing inputs', () => {
  const earlier = { ...thread, id: '20000000-0000-4000-8000-000000000002', atMs: 0, replies: [] };
  const input = structuredClone({ asset, threads: [thread, earlier] });
  const normalized = normalizeReview(input);
  assert.deepEqual(normalized, { asset, threads: [earlier, thread] });
  normalized.asset.filename = 'other.mp4';
  normalized.threads[1].replies[0].body = 'edited';
  assert.deepEqual(input, { asset, threads: [thread, earlier] });
});

test('a malformed later thread rejects the entire replacement before publishing any part', () => {
  let state = normalizeReview({ asset, threads: [thread] });
  const original = state;
  const invalid = { ...thread, id: '20000000-0000-4000-8000-000000000002', replies: null };
  assert.throws(() => { state = normalizeReview({ asset, threads: [thread, invalid] }); }, /review response/i);
  assert.equal(state, original);
  state = normalizeReview({ asset, threads: [] });
  assert.deepEqual(state.threads, []);
});

test('review snapshot rejects invalid assets, thread lists and reused record IDs', () => {
  for (const input of [null, { asset, threads: {} }, { asset: { ...asset, size: '500' }, threads: [] },
    { asset: { ...asset, lastModified: 'invalid' }, threads: [] }, { asset, threads: [thread, thread] }]) {
    assert.throws(() => normalizeReview(input), /review response/i);
  }
});

test('comment and resolve responses require a full thread for the expected asset and mutation', () => {
  const edit = { id: thread.id, resolved: false };
  assert.deepEqual(normalizeThread(thread, asset.key, edit), thread);
  for (const bad of [null, reply, { ...thread, replies: {} }, { ...thread, atMs: -1 },
    { ...thread, resolved: 'false' }, { ...thread, replies: [{ ...reply, body: null }] },
    { ...thread, assetKey: 'wrong-key' }, { ...thread, id: reply.id }, { ...thread, resolved: true }]) {
    assert.throws(() => normalizeThread(bad, asset.key, edit), /review response/i);
  }
  assert.throws(() => normalizeThread(thread, asset.key, { id: thread.id, atMs: 2000 }), /review response/i);
});

test('reply responses require a single matching reply with a valid ID, author, body and timestamp', () => {
  const attempt = { id: reply.id, author: reply.author, body: reply.body };
  assert.deepEqual(normalizeReply(reply, attempt), reply);
  for (const bad of [{ ...thread, id: reply.id }, { ...reply, id: 'malformed' }, { ...reply, author: ' ' }, { ...reply, body: [] },
    { ...reply, createdAt: null }, { ...reply, body: 'different' }, { ...reply, id: thread.id }]) {
    assert.throws(() => normalizeReply(bad, attempt), /review response/i);
  }
});
