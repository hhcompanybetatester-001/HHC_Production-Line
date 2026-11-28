import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import {
  appendRootPage, blockingDelta, commentTypeMatches, createGenerationGuard, createMutationKeyer, createReviewModel, frameForMilliseconds,
  markerPosition, mergeHydratedComments, millisecondsForFrame, secondsForFrame, smpteTimecode,
} from '../public/review-model.js';
import { annotationToSvg, normalizeAnnotation, normalizedVideoPoint, videoContentRect } from '../public/review-annotations.js';

const id = suffix => '30000000-0000-4000-8000-' + String(suffix).padStart(12, '0');
const probe = { fps_num: 30000, fps_den: 1001, duration_ms: 60_000, width: 1920, height: 1080 };
const root = (suffix, frame = suffix * 10) => ({
  id: id(suffix), parent_id: null, author_name: 'Reviewer ' + suffix, body: 'Comment ' + suffix,
  frame_index: frame, frame_ms: millisecondsForFrame(frame, probe), completed_at: null, replies: [], reply_count: 0,
});

test('SMPTE conversion, exact frame seeking, and marker positions use the authoritative rational frame rate', () => {
  assert.equal(frameForMilliseconds(1001, probe), 30);
  assert.equal(millisecondsForFrame(30, probe), 1001);
  assert.equal(smpteTimecode(0, probe), '00:00:00:00');
  assert.equal(smpteTimecode(30, probe), '00:00:01:00');
  assert.equal(smpteTimecode(1798, probe), '00:00:59:28');
  assert.equal(markerPosition(900, probe), 50.05);
  for (const frameRate of [30, 60]) {
    const exact = { fps_num: frameRate, fps_den: 1 };
    let seconds = 0;
    for (let expected = 1; expected <= 4; expected += 1) {
      seconds = Math.floor(secondsForFrame(frameForMilliseconds(seconds * 1000, exact) + 1, exact) * 1_000_000) / 1_000_000;
      assert.equal(frameForMilliseconds(seconds * 1000, exact), expected);
    }
  }
});

test('blocking count deltas follow root completion, reopening, creation, and deletion', () => {
  const open = { ...root(1), blocking: true, deleted_at: null };
  assert.equal(blockingDelta(null, open), 1);
  assert.equal(blockingDelta(open, { ...open, completed_at: '2026-11-28T00:00:00Z' }), -1);
  assert.equal(blockingDelta({ ...open, completed_at: '2026-11-28T00:00:00Z' }, open), 1);
  assert.equal(blockingDelta(open, { ...open, deleted_at: '2026-11-28T00:00:00Z' }), -1);
  assert.equal(blockingDelta(open, { ...open, body: 'edited' }), 0);
});

test('root pagination de-duplicates comments and hydration preserves the active selection', () => {
  let model = createReviewModel({
    scope: { id: id(90), version: 4, event_cursor: 8, media: { media_probe: probe } },
    capabilities: { create_root: true }, roots: [root(1), root(2)], has_more_roots: true, next_root_after: 2,
  });
  model.selectedId = id(2);
  model = appendRootPage(model, { roots: [root(2), root(3)], has_more_roots: false, next_root_after: 3 });
  assert.deepEqual(model.roots.map(comment => comment.id), [id(1), id(2), id(3)]);
  model = mergeHydratedComments(model, [{ ...root(2), body: 'Updated' }, { ...root(4), parent_id: id(1) }], 5, 12);
  assert.equal(model.selectedId, id(2));
  assert.equal(model.roots[1].body, 'Updated');
  assert.equal(model.roots[0].replies[0].id, id(4));
  assert.equal(model.version, 5);
  assert.equal(model.cursor, 12);
});

test('generation guard discards stale reads without discarding the latest response', async () => {
  const guard = createGenerationGuard();
  const first = guard.begin();
  const second = guard.begin();
  assert.equal(first.publish('old'), false);
  assert.equal(second.publish('new'), true);
  assert.equal(guard.value(), 'new');
});

test('mutation keys survive ambiguous retries and rotate only after a definitive result or changed payload', () => {
  let next = 0;
  const keys = createMutationKeyer(() => `key-${++next}`);
  const first = keys.for('root', { body: 'same' });
  assert.equal(keys.for('root', { body: 'same' }), first);
  assert.notEqual(keys.for('root', { body: 'changed' }), first);
  keys.acknowledge('root', { body: 'same' });
  assert.notEqual(keys.for('root', { body: 'same' }), first);
  const envelope = keys.envelope('reply', { body: 'durable' }, 7);
  assert.deepEqual(keys.envelope('reply', { body: 'durable' }, 9), envelope);
  assert.equal(envelope.version, 7);
});

test('person/type/status filters recognize mentions, hashtags, attachments, annotations, and reactions', () => {
  const comment = { ...root(1), author_id: id(30), body: 'แก้ #brand และแจ้ง @editor', annotation: { type: 'rect' },
    attachments: [{ id: id(31) }], reactions: [{ emoji: '👍', count: 1 }] };
  for (const type of ['mention', 'hashtag', 'attachment', 'annotation', 'reaction']) assert.equal(commentTypeMatches(comment, type), true);
  assert.equal(commentTypeMatches(comment, 'completed'), false);
  assert.equal(commentTypeMatches({ ...comment, completed_at: '2026-11-28T00:00:00Z' }, 'completed'), true);
});

test('annotations are bounded normalized geometry and render without injecting markup', () => {
  assert.deepEqual(normalizeAnnotation({ type: 'rect', x: .2, y: .3, width: .4, height: .2 }),
    { type: 'rect', x: .2, y: .3, width: .4, height: .2 });
  assert.equal(normalizeAnnotation({ type: 'rect', x: -1, y: 0, width: 2, height: 1 }), null);
  assert.match(annotationToSvg({ type: 'point', x: .5, y: .25 }), /cx="50" cy="25"/);
  assert.equal(annotationToSvg({ type: '<script>', x: .5, y: .5 }), '');
  assert.deepEqual(videoContentRect({ width: 1000, height: 1000 }, 1920, 1080), { x: 0, y: 218.75, width: 1000, height: 562.5 });
  assert.deepEqual(normalizedVideoPoint({ x: 500, y: 500 }, { x: 0, y: 218.75, width: 1000, height: 562.5 }), { x: .5, y: .5 });
  assert.equal(normalizedVideoPoint({ x: 500, y: 100 }, { x: 0, y: 218.75, width: 1000, height: 562.5 }), null);
});

test('review shell is semantic, accessible, responsive, and obtains all private data through APIs', async () => {
  const [html, css, js] = await Promise.all([
    readFile(new URL('../public/review.html', import.meta.url), 'utf8'),
    readFile(new URL('../public/review.css', import.meta.url), 'utf8'),
    readFile(new URL('../public/review.js', import.meta.url), 'utf8'),
  ]);
  assert.match(html, /<video[^>]+id="review-video"/);
  assert.match(html, /aria-label="ไทม์ไลน์คอมเมนต์"/);
  assert.match(html, /aria-label="ความคิดเห็นตามเฟรม"/);
  assert.match(html, /id="review-timecode"/);
  assert.match(html, /id="review-connection"[^>]+role="status"/);
  for (const id of ['review-person-filter', 'review-type-filter', 'review-attachment-input', 'review-annotation-point',
    'review-annotation-rect', 'review-annotation-freehand', 'review-decision-footer', 'review-fields-form']) assert.match(html, new RegExp(`id="${id}"`));
  assert.match(css, /@media \(max-width: 900px\)/);
  assert.match(css, /:focus-visible/);
  assert.match(css, /prefers-reduced-motion/);
  assert.match(js, /\/review\/resolve/);
  assert.match(js, /\/media-ticket/);
  assert.match(js, /startAutoRefresh/);
  assert.match(js, /\/attachments/);
  assert.match(js, /operation: 'edit'|mutate\('edit'/);
  assert.match(js, /operation: 'delete'|mutate\('delete'/);
  assert.match(js, /delta\.next_cursor/);
  assert.doesNotMatch(js, /mergeHydratedComments\(model, hydrated\.comments, hydrated\.scope_version, hydrated\.event_cursor\)/);
  assert.match(js, /mediaRefreshTimer/);
  assert.match(js, /mediaFailureCount >= 3/);
  assert.match(js, /composerAttempt/);
  assert.match(js, /historicalReplay/);
  assert.match(js, /reserved\.committed/);
  assert.match(js, /appendAttachments\(li, reply\.attachments/);
  assert.doesNotMatch(js, /localStorage/);
  assert.doesNotMatch(js, /SUPABASE|service_role|REVIEW_MEDIA_TICKET_KEY/);
});
