export function formatTimecode(ms, fps) {
  const frames = Math.round(Math.max(ms, 0) * fps / 1000);
  const seconds = Math.floor(frames / fps);
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60, frames % fps]
    .map(part => String(part).padStart(2, '0')).join(':');
}

export function sortThreads(threads) {
  return [...threads].sort((a, b) => a.atMs - b.atMs || a.createdAt.localeCompare(b.createdAt));
}

export function unresolvedThreads(threads) {
  return sortThreads(threads.filter(thread => !thread.resolved));
}

export function markerPercent(atMs, durationMs) {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return null;
  return Math.min(100, Math.max(0, 100 * atMs / durationMs));
}

function requireShape(valid) {
  if (!valid) throw new Error('The local server returned an invalid review response.');
}

const hasText = value => typeof value === 'string' && value.trim().length > 0;
const isDate = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function readComment(value, expected, seen) {
  requireShape(value && typeof value.id === 'string' && uuid.test(value.id) && !seen.has(value.id));
  requireShape(hasText(value.author) && hasText(value.body) && isDate(value.createdAt));
  requireShape(Object.entries(expected).every(([key, field]) => value[key] === field));
  seen.add(value.id);
  const { id, author, body, createdAt } = value;
  return { id, author, body, createdAt };
}

export function normalizeReply(value, expected = {}, seen = new Set()) {
  const comment = readComment(value, expected, seen);
  requireShape(!('replies' in value || 'atMs' in value || 'resolved' in value || 'assetKey' in value));
  return comment;
}

export function normalizeThread(value, assetKey, expected = {}, seen = new Set()) {
  const comment = readComment(value, expected, seen);
  requireShape(value.assetKey === assetKey && Number.isSafeInteger(value.atMs) && value.atMs >= 0);
  requireShape(typeof value.resolved === 'boolean' && Array.isArray(value.replies));
  const replies = value.replies.map(reply => normalizeReply(reply, {}, seen));
  return { ...comment, assetKey, atMs: value.atMs, resolved: value.resolved, replies };
}

export function normalizeReview(value) {
  requireShape(value?.asset && Array.isArray(value.threads));
  const { key, filename, size, mediaUrl, lastModified } = value.asset;
  requireShape(hasText(key) && hasText(filename) && Number.isSafeInteger(size) && size > 0);
  requireShape(mediaUrl === '/api/review/media' && isDate(lastModified));
  const seen = new Set();
  const threads = value.threads.map(thread => normalizeThread(thread, key, {}, seen));
  return { asset: { key, filename, size, mediaUrl, lastModified }, threads: sortThreads(threads) };
}
