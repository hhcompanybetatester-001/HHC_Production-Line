import { formatTimecode, markerPercent, normalizeReply, normalizeReview, normalizeThread, sortThreads, unresolvedThreads } from './review-model.js';

const byId = id => document.getElementById(id);
const video = byId('video');
const rail = byId('marker-rail');
const list = byId('threads');
const form = byId('composer');
const author = byId('author');
const body = byId('body');
const post = byId('post');
const trigger = byId('drawer-trigger');
const inspector = byId('inspector');
const tabs = [byId('comments-tab'), byId('fields-tab')];
const wide = matchMedia('(min-width: 60rem)');
const clock = ms => formatTimecode(ms, 60);
const mediaReady = () => !video.error && Number.isFinite(video.duration) && video.duration > 0;
const commentsUrl = '/api/review/comments';
const nameKey = 'hamhang.review.displayName';
let threads = [];
let views = new Map();
const markers = new Map();
const drafts = new Map();
let asset;
let replyTo = null;
let sending = false;

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(label, className, onClick) {
  const node = element('button', className, label);
  node.type = 'button';
  node.addEventListener('click', onClick);
  return node;
}

function announce(message) {
  byId('status').textContent = message;
}

async function request(url, method = 'GET', data) {
  const options = { method, signal: AbortSignal.timeout(15000) };
  if (data) {
    options.headers = { 'Content-Type': 'application/json' };
    options.body = JSON.stringify(data);
  }
  const response = await fetch(url, options);
  const json = await response.json();
  if (!response.ok) throw new Error(json.error?.message || 'The local server could not complete the request.');
  return json;
}

function selectTab(tab, focus = false) {
  for (const item of tabs) {
    const active = item === tab;
    item.setAttribute('aria-selected', String(active));
    item.tabIndex = active ? 0 : -1;
    byId(item.getAttribute('aria-controls')).hidden = !active;
  }
  if (focus) tab.focus();
}
for (const [index, tab] of tabs.entries()) {
  tab.addEventListener('click', () => selectTab(tab));
  tab.addEventListener('keydown', event => {
    let next;
    if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = tabs.length - 1;
    else if (event.key === 'ArrowLeft') next = (index + tabs.length - 1) % tabs.length;
    else if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
    else return;
    event.preventDefault();
    selectTab(tabs[next], true);
  });
}

function setDrawer(open, focus = true) {
  inspector.classList.toggle('is-open', open);
  trigger.setAttribute('aria-expanded', String(open));
  if (focus) (open ? tabs.find(tab => tab.tabIndex === 0) : trigger).focus();
}
trigger.addEventListener('click', () => setDrawer(!inspector.classList.contains('is-open')));
byId('drawer-close').addEventListener('click', () => setDrawer(false));
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !wide.matches && inspector.classList.contains('is-open')) {
    event.preventDefault();
    setDrawer(false);
  }
});
wide.addEventListener('change', () => {
  const active = document.activeElement;
  setDrawer(false, false);
  if (!wide.matches && inspector.contains(active)) trigger.focus();
  if (wide.matches && (active === trigger || active === byId('drawer-close'))) tabs.find(tab => tab.tabIndex === 0).focus();
});

function seek(atMs) {
  if (mediaReady()) video.currentTime = Math.min(video.duration, atMs / 1000);
}

function renderFields() {
  if (asset) byId('filename').textContent = asset.filename;
  const dimensions = video.videoWidth ? video.videoWidth + ' × ' + video.videoHeight : 'Awaiting video';
  const duration = mediaReady() ? clock(video.duration * 1000) : '—';
  byId('duration').textContent = duration;
  const summary = [];
  if (asset) summary.push(new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(asset.size / 1e6) + ' MB');
  if (video.videoWidth) summary.push(dimensions);
  byId('video-summary').textContent = summary.join('  ·  ') || 'Loading video details…';
  const rows = [
    ['Filename', asset?.filename ?? '—'],
    ['Dimensions', dimensions],
    ['Duration', duration],
    ['Review timebase', '60 fps'],
    ['File size', asset ? asset.size.toLocaleString() + ' bytes' : '—'],
    ['Modified', asset ? new Date(asset.lastModified).toLocaleString() : '—'],
  ];
  byId('fields').replaceChildren(...rows.map(([key, value]) => {
    const row = element('div');
    row.append(element('dt', '', key), element('dd', '', value));
    return row;
  }));
}

function layoutMarkers() {
  // Stack nearby targets vertically so even coincident timestamps can be selected.
  const ends = [];
  const target = parseFloat(getComputedStyle(rail).getPropertyValue('--target'));
  for (const thread of unresolvedThreads(threads)) {
    const marker = markers.get(thread.id);
    const percent = markerPercent(thread.atMs, video.duration * 1000);
    if (!marker || percent === null) continue;
    const x = rail.clientWidth * percent / 100;
    let row = ends.findIndex(end => end <= x);
    if (row === -1) row = ends.length;
    ends[row] = x + target;
    marker.style.left = percent + '%';
    marker.style.top = row * target + 'px';
    marker.style.setProperty('--stem-height', row * target + 'px');
  }
  rail.style.height = Math.max(1, ends.length) * target + 'px';
}

function syncMarkers() {
  const open = unresolvedThreads(threads);
  const keep = new Set(open.map(thread => thread.id));
  for (const [id, marker] of markers) {
    if (!keep.has(id)) {
      marker.remove();
      markers.delete(id);
    }
  }
  let nextMarker = null;
  for (const thread of [...open].reverse()) {
    if (!markers.has(thread.id)) {
      const label = 'Seek to ' + clock(thread.atMs) + ' · ' + thread.body;
      const marker = button('', 'marker', () => seek(thread.atMs));
      marker.setAttribute('aria-label', label);
      marker.title = label;
      rail.insertBefore(marker, nextMarker);
      markers.set(thread.id, marker);
    }
    nextMarker = markers.get(thread.id);
    nextMarker.hidden = !mediaReady();
  }
  if (asset) {
    byId('open-count').textContent = String(open.length);
    byId('comment-count').textContent = String(threads.length);
    byId('empty').hidden = threads.length > 0;
  }
  layoutMarkers();
}
new ResizeObserver(layoutMarkers).observe(rail);

function replyNode(reply, pending = false) {
  const node = element('li');
  node.append(element('span', 'reply-author', reply.author), element('p', 'reply-body', reply.body));
  if (pending) node.append(element('span', 'reply-pending', 'Sending reply…'));
  return node;
}

function renderResolution(thread) {
  const view = views.get(thread.id);
  view.toggle.textContent = thread.resolved ? 'Reopen' : 'Resolve';
  view.state.textContent = thread.resolved ? 'Resolved' : '';
  syncMarkers();
}

async function toggleResolved(thread) {
  const view = views.get(thread.id);
  if (view.toggle.getAttribute('aria-disabled') === 'true') return;
  const previous = thread.resolved;
  thread.resolved = !previous;
  view.toggle.setAttribute('aria-disabled', 'true');
  view.notice.hidden = true;
  renderResolution(thread);
  try {
    const resolved = thread.resolved;
    const response = await request(commentsUrl + '/' + thread.id, 'PATCH', { resolved });
    normalizeThread(response, asset.key, { id: thread.id, resolved });
    renderResolution(thread);
    announce(thread.resolved ? 'Thread resolved.' : 'Thread reopened.');
  } catch (error) {
    thread.resolved = previous;
    renderResolution(thread);
    const message = 'Could not ' + (previous ? 'reopen' : 'resolve') + ' this thread. ' + error.message;
    view.notice.firstChild.textContent = message;
    view.notice.hidden = false;
    announce(message);
  } finally {
    view.toggle.removeAttribute('aria-disabled');
  }
}

function createThreadView(thread) {
  const item = element('li', 'thread');
  const meta = element('div', 'thread-meta');
  const time = button(clock(thread.atMs), 'time-link', () => seek(thread.atMs));
  time.setAttribute('aria-label', 'Seek to ' + clock(thread.atMs));
  time.disabled = !mediaReady();
  const state = element('span', 'state-label', thread.resolved ? 'Resolved' : '');
  meta.append(time, element('span', 'thread-author', thread.author), state);
  const replies = element('ol', 'replies');
  replies.setAttribute('aria-label', 'Replies');
  for (const saved of thread.replies) replies.append(replyNode(saved));
  const actions = element('div', 'actions');
  const reply = button('Reply', 'quiet', () => switchComposer(thread));
  const toggle = button(thread.resolved ? 'Reopen' : 'Resolve', 'quiet', () => toggleResolved(thread));
  reply.disabled = sending;
  actions.append(reply, toggle);
  const notice = element('div', 'notice');
  notice.hidden = true;
  notice.append(element('p'), button('Retry change', '', () => {
    toggle.focus();
    toggleResolved(thread);
  }));
  item.append(meta, element('p', 'thread-body', thread.body), replies, actions, notice);
  return { item, time, state, replies, reply, toggle, notice };
}

function syncComposer() {
  const ready = replyTo || mediaReady();
  const retry = drafts.get(replyTo?.id)?.attempt;
  post.textContent = sending ? 'Sending…' : retry ? (replyTo ? 'Retry reply' : 'Retry comment')
    : replyTo ? 'Post reply' : 'Post at current time';
  post.setAttribute('aria-disabled', String(sending || !ready));
  byId('compose-heading').textContent = replyTo ? 'Add a reply' : 'Add a comment';
  byId('cancel-reply').hidden = !replyTo;
  byId('cancel-reply').disabled = sending;
  byId('reply-context').hidden = !replyTo;
  byId('reply-context').textContent = replyTo ? 'To ' + replyTo.author + ' · ' + clock(replyTo.atMs) : '';
  form.querySelector('label[for="body"]').textContent = replyTo ? 'Reply' : 'Comment';
  form.setAttribute('aria-busy', String(sending));
  author.readOnly = sending;
  body.readOnly = sending;
  for (const view of views.values()) view.reply.disabled = sending;
  const help = byId('compose-help');
  const failure = drafts.get(replyTo?.id)?.error;
  help.classList.toggle('is-error', Boolean(failure));
  help.textContent = failure || (replyTo ? 'Posts in this thread.' : ready ? 'Posts at the current playback time.'
    : video.error ? 'Retry the video to post a timestamped comment.' : 'Waiting for video metadata.');
}

function switchComposer(thread) {
  if (sending) return;
  const priorKey = replyTo?.id;
  drafts.set(priorKey, { ...drafts.get(priorKey), body: body.value });
  replyTo = thread;
  body.value = drafts.get(thread?.id)?.body || '';
  syncComposer();
  (author.value.trim() ? body : author).focus();
}

byId('cancel-reply').addEventListener('click', () => switchComposer(null));
try { author.value = localStorage.getItem(nameKey) || ''; } catch { /* Storage may be unavailable. */ }
author.addEventListener('input', () => {
  try { localStorage.setItem(nameKey, author.value); } catch { /* The review is still usable. */ }
  clearChangedAttempt();
});
body.addEventListener('input', clearChangedAttempt);
function clearChangedAttempt() {
  const draft = drafts.get(replyTo?.id);
  if (draft?.attempt && (draft.attempt.body !== body.value.trim() || draft.attempt.author !== author.value.trim())) {
    drafts.delete(replyTo?.id);
    syncComposer();
  }
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (sending || !asset || (!replyTo && !mediaReady())) return;
  for (const [field, maximum] of [[author, 80], [body, 2000]]) {
    const length = [...field.value.trim()].length;
    if (length < 1 || length > maximum) {
      field.setCustomValidity('Enter 1 to ' + maximum.toLocaleString() + ' characters.');
      field.reportValidity();
      field.setCustomValidity('');
      return;
    }
  }
  const parent = replyTo;
  const key = parent?.id;
  const previous = drafts.get(key)?.attempt;
  const name = author.value.trim();
  const text = body.value.trim();
  const attempt = previous?.author === name && previous.body === text ? previous : {
    id: crypto.randomUUID(), author: name, body: text,
    ...(parent ? {} : { atMs: Math.round(video.currentTime * 1000) }),
  };
  drafts.set(key, { attempt, body: body.value });
  sending = true;
  syncComposer();
  const pending = parent ? replyNode(attempt, true) : null;
  if (parent) views.get(key).replies.append(pending);
  announce(parent ? 'Sending reply.' : 'Sending comment.');
  try {
    const response = await request(parent ? commentsUrl + '/' + key + '/replies' : commentsUrl, 'POST', attempt);
    if (parent) {
      const saved = normalizeReply(response, attempt);
      parent.replies.push(saved);
      pending.replaceWith(replyNode(saved));
    } else {
      const saved = normalizeThread(response, asset.key, attempt);
      const view = createThreadView(saved);
      threads.push(saved);
      const ordered = sortThreads(threads);
      const next = ordered[ordered.indexOf(saved) + 1];
      views.set(saved.id, view);
      list.insertBefore(view.item, next ? views.get(next.id).item : null);
      syncMarkers();
    }
    drafts.delete(key);
    replyTo = null;
    body.value = drafts.get(undefined)?.body || '';
    announce(parent ? 'Reply saved.' : 'Comment saved.');
  } catch (error) {
    pending?.remove();
    const message = 'Could not confirm the ' + (parent ? 'reply' : 'comment') + '. ' + error.message;
    drafts.set(key, { attempt, body: body.value, error: message });
    announce(message);
  } finally {
    sending = false;
    syncComposer();
  }
});

function syncMedia() {
  renderFields();
  syncMarkers();
  for (const view of views.values()) view.time.disabled = !mediaReady();
  syncComposer();
}
video.addEventListener('loadedmetadata', () => {
  byId('media-error').hidden = true;
  syncMedia();
});
video.addEventListener('durationchange', syncMedia);
video.addEventListener('error', () => {
  byId('media-error').hidden = false;
  syncMedia();
  announce('Video playback is unavailable. Retry video.');
});
byId('retry-media').addEventListener('click', () => {
  video.focus();
  byId('media-error').hidden = true;
  video.load();
});
video.addEventListener('timeupdate', () => {
  byId('current-time').textContent = clock(video.currentTime * 1000);
});

async function loadReview() {
  const retrying = !byId('load-error').hidden;
  byId('loading').hidden = false;
  byId('load-error').hidden = true;
  try {
    const data = normalizeReview(await request('/api/review'));
    const rows = document.createDocumentFragment();
    const nextViews = new Map();
    for (const thread of data.threads) {
      const view = createThreadView(thread);
      nextViews.set(thread.id, view);
      rows.append(view.item);
    }
    list.replaceChildren(rows);
    asset = data.asset;
    threads = data.threads;
    views = nextViews;
    markers.clear();
    rail.replaceChildren();
    syncMedia();
    form.hidden = false;
    byId('load-message').textContent = '';
    if (retrying) announce('Review loaded.');
  } catch (error) {
    byId('load-message').textContent = 'Could not load the review. ' + error.message;
    byId('load-error').hidden = false;
    announce('Could not load the review. Retry review.');
  } finally {
    byId('loading').hidden = true;
  }
}
byId('retry-load').addEventListener('click', () => {
  tabs.find(tab => tab.tabIndex === 0).focus();
  loadReview();
});
byId('media-error').hidden = !video.error;
loadReview();
