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
