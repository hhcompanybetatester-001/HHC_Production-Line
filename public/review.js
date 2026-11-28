import {
  appendRootPage, createReviewModel, frameForMilliseconds, markerPosition,
  mergeHydratedComments, millisecondsForFrame, smpteTimecode,
} from './review-model.js';
import { annotationToSvg } from './review-annotations.js';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const byId = id => document.getElementById(id);
const request = (...args) => window.uatRequest(...args);
const video = byId('review-video');
const stage = byId('review-stage');
const threads = byId('review-threads');
const markers = byId('review-markers');
const timeline = byId('review-timeline');
const timecode = byId('review-timecode');
const composer = byId('review-composer');
const connection = byId('review-connection');
let model;
let projectId;
let submissionId;
let refresh;
let loadingMore = false;
let mutating = false;

function probe() { return model?.scope?.media?.media_probe ?? {}; }
function currentFrame() { return frameForMilliseconds(video.currentTime * 1000, probe()); }
function selectedRoot() { return model?.roots.find(comment => comment.id === model.selectedId); }
function setConnection(text, state) { connection.textContent = text; connection.dataset.state = state; }
function showError(error) {
  const alert = byId('review-alert');
  alert.textContent = error?.message || 'เปิด Review ไม่สำเร็จ กรุณาลองใหม่';
  alert.hidden = false;
}

function setFrame(frame, play = false) {
  video.currentTime = millisecondsForFrame(frame, probe()) / 1000;
  if (play) video.play().catch(() => {});
  updatePlayback();
}

function updatePlayback() {
  if (!model) return;
  const frame = currentFrame();
  const code = smpteTimecode(frame, probe());
  timecode.value = code;
  timecode.textContent = code;
  byId('review-composer-time').textContent = code;
  const duration = Number(probe().duration_ms || video.duration * 1000 || 0);
  const progress = duration ? Math.min(100, Math.max(0, video.currentTime * 1000 / duration * 100)) : 0;
  byId('review-playhead').style.left = progress + '%';
  timeline.setAttribute('aria-valuemax', String(Math.max(0, frameForMilliseconds(duration, probe()))));
  timeline.setAttribute('aria-valuenow', String(frame));
  timeline.setAttribute('aria-valuetext', code);
  stage.dataset.playing = String(!video.paused);
  const symbol = video.paused ? '▶' : '❚❚';
  byId('review-play').textContent = symbol;
  byId('review-play').setAttribute('aria-label', video.paused ? 'เล่นวิดีโอ' : 'หยุดวิดีโอ');
}

function seekFromTimeline(event) {
  const bounds = timeline.getBoundingClientRect();
  if (!bounds.width) return;
  const ratio = Math.min(1, Math.max(0, (event.clientX - bounds.left) / bounds.width));
  const duration = Number(probe().duration_ms || video.duration * 1000 || 0);
  setFrame(frameForMilliseconds(duration * ratio, probe()));
}

function chooseComment(id, seek = true) {
  if (!model?.roots.some(comment => comment.id === id)) return;
  model.selectedId = id;
  const root = selectedRoot();
  if (seek) setFrame(root.frame_index);
  renderComments();
  renderMarkers();
  renderAnnotation();
}

function renderMarkers() {
  markers.replaceChildren();
  for (const comment of model.roots) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'review-marker';
    button.style.left = markerPosition(comment.frame_index, probe()) + '%';
    button.dataset.commentId = comment.id;
    button.dataset.completed = String(Boolean(comment.completed_at));
    button.setAttribute('aria-current', String(comment.id === model.selectedId));
    button.setAttribute('aria-label', `${smpteTimecode(comment.frame_index, probe())} · ${comment.author_name}`);
    markers.append(button);
  }
}

function renderAnnotation() {
  byId('review-annotation-layer').innerHTML = annotationToSvg(selectedRoot()?.annotation);
}

function commentMatches(comment) {
  const query = byId('review-search').value.trim().toLocaleLowerCase('th');
  const filter = byId('review-filter').value;
  if (filter === 'open' && comment.completed_at) return false;
  if (filter === 'completed' && !comment.completed_at) return false;
  const haystack = [comment.body, comment.author_name, ...(comment.replies ?? []).flatMap(reply => [reply.body, reply.author_name])]
    .join(' ').toLocaleLowerCase('th');
  return !query || haystack.includes(query);
}

function smallButton(label, action, commentId, extra = {}) {
  const button = document.createElement('button');
  button.type = 'button'; button.textContent = label; button.dataset.action = action; button.dataset.commentId = commentId;
  for (const [key, value] of Object.entries(extra)) button.dataset[key] = value;
  return button;
}

function commentItem(comment) {
  const item = document.createElement('li');
  item.className = 'review-thread'; item.dataset.commentId = comment.id;
  item.setAttribute('aria-current', String(comment.id === model.selectedId));
  const header = document.createElement('div'); header.className = 'review-thread-header';
  const author = document.createElement('strong'); author.textContent = comment.author_name || 'สมาชิก';
  const frame = smallButton(smpteTimecode(comment.frame_index, probe()), 'select', comment.id);
  frame.className = 'review-frame-button';
  const date = document.createElement('time'); date.dateTime = comment.created_at || ''; date.textContent = comment.completed_at ? 'เสร็จแล้ว' : 'ยังไม่เสร็จ';
  header.append(author, frame, date);
  const body = document.createElement('p'); body.textContent = comment.deleted_at ? 'คอมเมนต์นี้ถูกลบแล้ว' : comment.body || '';
  const actions = document.createElement('div'); actions.className = 'review-thread-actions';
  actions.append(smallButton('ตอบกลับ', 'reply', comment.id), smallButton('👍', 'react', comment.id, { emoji: '👍' }));
  if (model.capabilities.complete_root && !comment.deleted_at) {
    actions.append(smallButton(comment.completed_at ? 'เปิดอีกครั้ง' : 'ทำเสร็จแล้ว', comment.completed_at ? 'reopen' : 'complete', comment.id));
  }
  item.append(header, body, actions);
  if (comment.replies?.length) {
    const replies = document.createElement('ol'); replies.className = 'review-replies';
    for (const reply of comment.replies) {
      const li = document.createElement('li');
      const strong = document.createElement('strong'); strong.textContent = reply.author_name || 'สมาชิก';
      const text = document.createElement('p'); text.textContent = reply.deleted_at ? 'ข้อความนี้ถูกลบแล้ว' : reply.body || '';
      li.append(strong, text); replies.append(li);
    }
    item.append(replies);
  }
  return item;
}

function renderComments() {
  if (!model) return;
  let roots = model.roots.filter(commentMatches);
  if (byId('review-sort').value === 'newest') roots = [...roots].reverse();
  threads.replaceChildren(...roots.map(commentItem));
  byId('review-thread-state').textContent = roots.length ? '' : 'ยังไม่มีคอมเมนต์ที่ตรงกับตัวกรอง';
  byId('review-load-more').hidden = !model.hasMoreRoots;
  const root = selectedRoot();
  const replying = !model.capabilities.create_root && root;
  byId('review-composer-mode').textContent = replying ? `ตอบกลับ ${root.author_name}` : 'คอมเมนต์ที่เฟรมปัจจุบัน';
  byId('review-comment-submit').disabled = mutating || (!model.capabilities.create_root && !replying);
}

function renderFields() {
  const media = model.scope.media;
  const values = [
    ['สถานะ', model.scope.status], ['ฉบับ', model.scope.revision_number], ['ไฟล์', media.filename],
    ['ขนาด', `${(media.byte_size / 1024 / 1024).toFixed(1)} MiB`],
    ['ภาพ', `${media.media_probe.width} × ${media.media_probe.height}`],
    ['เฟรมเรต', `${media.media_probe.fps_num}/${media.media_probe.fps_den} fps`],
  ];
  const fragment = document.createDocumentFragment();
  for (const [label, value] of values) {
    const dt = document.createElement('dt'); dt.textContent = label;
    const dd = document.createElement('dd'); dd.textContent = value ?? '—';
    fragment.append(dt, dd);
  }
  byId('review-fields').replaceChildren(fragment);
}

function render() {
  byId('review-title').textContent = model.scope.media.filename;
  byId('review-project').textContent = `Project ${model.scope.project_id.slice(0, 8)} · Stage ${model.scope.stage_id.slice(0, 8)}`;
  byId('review-revision-select').innerHTML = `<option>ฉบับ ${model.scope.revision_number}</option>`;
  byId('review-back').href = '/workflows.html?project=' + encodeURIComponent(model.scope.project_id);
  renderComments(); renderMarkers(); renderAnnotation(); renderFields(); updatePlayback();
}

async function exchangeMedia(action) {
  const ticket = await request(`/review/scopes/${model.scope.id}/media-ticket`, 'POST', { action });
  const response = await fetch(`${ticket.agent_origin}/v1/media/${encodeURIComponent(ticket.artifact_id)}/session`, {
    method: 'POST', headers: { authorization: `Bearer ${ticket.ticket}` }, mode: 'cors', cache: 'no-store',
  });
  if (!response.ok) throw new Error('LAN Media Agent ไม่พร้อมใช้งาน');
  const session = await response.json();
  if (typeof session.url !== 'string' || !session.url.startsWith(ticket.agent_origin + '/v1/playback/')) throw new Error('Media session ไม่ถูกต้อง');
  return session.url;
}

async function loadMedia() {
  video.src = await exchangeMedia('stream');
  video.load();
}

async function mutate(operation, payload) {
  if (mutating) return;
  mutating = true; renderComments();
  try {
    const result = await request(`/review/scopes/${model.scope.id}/mutations`, 'POST', {
      version: model.version, operation, payload, request_id: crypto.randomUUID(),
    });
    model.version = result.scope_version;
    model.cursor = result.event_cursor;
    if (result.result?.comment) model = mergeHydratedComments(model, [result.result.comment], result.scope_version, result.event_cursor);
    render();
  } catch (error) {
    if (error.status === 409) await reloadSnapshot();
    throw error;
  } finally { mutating = false; renderComments(); }
}

async function refreshDelta({ signal } = {}) {
  let hasMore = true;
  let applied = false;
  while (hasMore) {
    const delta = await request(`/review/scopes/${model.scope.id}/delta?after=${model.cursor}&limit=100`, 'GET', undefined, { signal });
    const ids = [...new Set((delta.events ?? []).map(event => event.comment_id).filter(Boolean))];
    if (ids.length) {
      const hydrated = await request(`/review/scopes/${model.scope.id}/hydrate`, 'POST', { ids }, { signal });
      model = mergeHydratedComments(model, hydrated.comments, hydrated.scope_version, hydrated.event_cursor);
      applied = true;
    } else {
      model.version = delta.scope_version;
      model.cursor = delta.next_cursor;
    }
    hasMore = delta.has_more === true;
    if (!hasMore) model.cursor = Math.max(model.cursor, delta.event_cursor ?? model.cursor);
  }
  if (applied) render();
  setConnection(navigator.onLine === false ? 'ออฟไลน์ · กำลังลองใหม่' : 'เรียลไทม์', navigator.onLine === false ? 'offline' : 'live');
  return true;
}

async function reloadSnapshot() {
  const snapshot = await request(`/review/scopes/${model.scope.id}?limit=50&replies=20`);
  const selected = model.selectedId;
  model = createReviewModel(snapshot);
  if (model.roots.some(comment => comment.id === selected)) model.selectedId = selected;
  render();
}

async function loadMore() {
  if (loadingMore || !model.hasMoreRoots) return;
  loadingMore = true; byId('review-load-more').disabled = true;
  try {
    const page = await request(`/review/scopes/${model.scope.id}?after=${model.nextRootAfter}&limit=50&replies=20`);
    model = appendRootPage(model, page); render();
  } finally { loadingMore = false; byId('review-load-more').disabled = false; }
}

function bind() {
  const toggle = () => video.paused ? video.play().catch(showError) : video.pause();
  byId('review-play').addEventListener('click', toggle);
  byId('review-big-play').addEventListener('click', toggle);
  byId('review-frame-back').addEventListener('click', () => setFrame(currentFrame() - 1));
  byId('review-frame-next').addEventListener('click', () => setFrame(currentFrame() + 1));
  byId('review-volume').addEventListener('input', event => { video.volume = Number(event.target.value); });
  byId('review-speed').addEventListener('change', event => { video.playbackRate = Number(event.target.value); });
  byId('review-fullscreen').addEventListener('click', () => stage.requestFullscreen?.());
  byId('review-download').addEventListener('click', async () => {
    try { window.location.assign(await exchangeMedia('download')); } catch (error) { showError(error); }
  });
  timeline.addEventListener('pointerdown', seekFromTimeline);
  timeline.addEventListener('keydown', event => {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault(); setFrame(currentFrame() + (event.key === 'ArrowRight' ? 1 : -1));
    }
  });
  markers.addEventListener('click', event => { const id = event.target.closest('[data-comment-id]')?.dataset.commentId; if (id) chooseComment(id); });
  threads.addEventListener('click', async event => {
    const button = event.target.closest('[data-action]'); if (!button) return;
    const id = button.dataset.commentId; const root = model.roots.find(comment => comment.id === id); if (!root) return;
    if (button.dataset.action === 'select') chooseComment(id);
    if (button.dataset.action === 'reply') { chooseComment(id); byId('review-comment-body').focus(); }
    if (['complete', 'reopen'].includes(button.dataset.action)) mutate(button.dataset.action, { comment_id: id }).catch(showError);
    if (button.dataset.action === 'react') mutate('react', { comment_id: id, emoji: button.dataset.emoji, active: true }).catch(showError);
  });
  for (const id of ['review-search', 'review-filter', 'review-sort']) byId(id).addEventListener('input', renderComments);
  byId('review-load-more').addEventListener('click', () => loadMore().catch(showError));
  composer.addEventListener('submit', async event => {
    event.preventDefault();
    const body = byId('review-comment-body').value.trim(); if (!body) return;
    const root = selectedRoot();
    const operation = model.capabilities.create_root ? 'root' : 'reply';
    const payload = operation === 'root'
      ? { id: crypto.randomUUID(), body, frame_ms: Math.round(video.currentTime * 1000), frame_index: currentFrame(), blocking: true, annotation: null }
      : { id: crypto.randomUUID(), parent_id: root?.id, body };
    try { await mutate(operation, payload); byId('review-comment-body').value = ''; byId('review-composer-feedback').textContent = 'บันทึกแล้ว'; }
    catch (error) { byId('review-composer-feedback').textContent = error.message; }
  });
  for (const event of ['timeupdate', 'play', 'pause', 'seeked', 'loadedmetadata']) video.addEventListener(event, updatePlayback);
  video.addEventListener('canplay', () => { stage.dataset.ready = 'true'; byId('review-download').disabled = false; });
  video.addEventListener('error', () => showError(new Error('เปิดวิดีโอจาก LAN Media Agent ไม่สำเร็จ')));
  document.addEventListener('keydown', event => {
    if (event.target.matches('input, textarea, select, button')) return;
    if (event.code === 'Space') { event.preventDefault(); toggle(); }
    else if (event.key === ',') setFrame(currentFrame() - 1);
    else if (event.key === '.') setFrame(currentFrame() + 1);
    else if (event.key === 'ArrowLeft') video.currentTime = Math.max(0, video.currentTime - 5);
    else if (event.key === 'ArrowRight') video.currentTime = Math.min(video.duration || Infinity, video.currentTime + 5);
  });
  const inspector = byId('review-inspector');
  byId('review-inspector-toggle').addEventListener('click', event => {
    const open = inspector.dataset.open !== 'true'; inspector.dataset.open = String(open); event.currentTarget.setAttribute('aria-expanded', String(open));
  });
  for (const [tabId, panelId] of [['review-comments-tab', 'review-comments-panel'], ['review-fields-tab', 'review-fields-panel']]) {
    byId(tabId).addEventListener('click', () => {
      for (const id of ['review-comments-tab', 'review-fields-tab']) byId(id).setAttribute('aria-selected', String(id === tabId));
      byId('review-comments-panel').hidden = panelId !== 'review-comments-panel';
      byId('review-fields-panel').hidden = panelId !== 'review-fields-panel';
    });
  }
}

async function boot() {
  bind();
  const query = new URLSearchParams(location.search);
  projectId = query.get('project'); submissionId = query.get('submission');
  if (!uuid.test(projectId ?? '') || !uuid.test(submissionId ?? '')) throw new Error('ลิงก์ Review ไม่ถูกต้อง');
  const snapshot = await request(`/review/resolve?project=${encodeURIComponent(projectId)}&submission=${encodeURIComponent(submissionId)}`);
  model = createReviewModel(snapshot); render();
  byId('review-app').setAttribute('aria-busy', 'false');
  setConnection('เรียลไทม์', 'live');
  refresh = window.startAutoRefresh({
    areas: ['review'], scopeId: model.scope.id, interval: 15000,
    canRefresh: () => !mutating && !document.hidden,
    refresh: refreshDelta,
    onError(error) { setConnection('ขาดการเชื่อมต่อ · กำลังลองใหม่', 'offline'); if (!navigator.onLine) return; console.warn(error); },
  });
  loadMedia().catch(showError);
}

boot().catch(error => { byId('review-app').setAttribute('aria-busy', 'false'); setConnection('เปิดไม่สำเร็จ', 'offline'); showError(error); });
