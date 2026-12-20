import {
  appendRootPage, blockingDelta, commentTypeMatches, createMutationKeyer, createReviewModel, frameForMilliseconds, markerPosition,
  mergeHydratedComments, millisecondsForFrame, secondsForFrame, smpteTimecode,
} from './review-model.js';
import { annotationToSvg, normalizedVideoPoint, videoContentRect } from './review-annotations.js';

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
let composerMode = { operation: 'root', commentId: null };
let annotationTool = null;
let pendingAnnotation = null;
let annotationStart = null;
let composerAttempt = null;
let mediaRefreshTimer = null;
let mediaRenewal = null;
let mediaGeneration = 0;
let mediaFailureCount = 0;
let mediaRetryTimer = null;
let posterUrl = null;
const mutationKeys = createMutationKeyer();

function probe() { return model?.scope?.media?.media_probe ?? {}; }
function currentFrame() { return frameForMilliseconds(video.currentTime * 1000, probe()); }
function selectedRoot() { return model?.roots.find(comment => comment.id === model.selectedId); }
function findComment(id) {
  for (const root of model?.roots ?? []) {
    if (root.id === id) return root;
    const reply = root.replies?.find(item => item.id === id); if (reply) return reply;
  }
  return null;
}
function setConnection(text, state) { connection.textContent = text; connection.dataset.state = state; }
function showError(error) {
  const alert = byId('review-alert');
  alert.textContent = error?.message || 'เปิด Review ไม่สำเร็จ กรุณาลองใหม่';
  alert.hidden = false;
}

function setFrame(frame, play = false) {
  video.currentTime = secondsForFrame(frame, probe());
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
  const playing = !video.paused || waitingForCompare;
  stage.dataset.playing = String(playing);
  const symbol = playing ? '❚❚' : '▶';
  byId('review-play').textContent = symbol;
  byId('review-play').setAttribute('aria-label', playing ? 'หยุดวิดีโอ' : 'เล่นวิดีโอ');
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
  const bounds = stage.getBoundingClientRect();
  const content = videoContentRect({ width: bounds.width, height: bounds.height }, probe().width, probe().height);
  const layer = byId('review-annotation-layer');
  if (content) Object.assign(layer.style, { left: `${content.x}px`, top: `${content.y}px`, width: `${content.width}px`, height: `${content.height}px` });
  const annotation = composerMode.operation === 'root' && pendingAnnotation ? pendingAnnotation : selectedRoot()?.annotation;
  layer.innerHTML = annotationToSvg(annotation);
}

function commentMatches(comment) {
  const query = byId('review-search').value.trim().toLocaleLowerCase('th');
  const filter = byId('review-filter').value;
  if (!commentTypeMatches(comment, filter)) return false;
  if (!commentTypeMatches(comment, byId('review-type-filter').value)) return false;
  if (byId('review-person-filter').value !== 'all' && comment.author_id !== byId('review-person-filter').value) return false;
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

function appendAttachments(container, attachments) {
  if (!attachments?.length) return;
  const list = document.createElement('div'); list.className = 'review-thread-attachments';
  for (const attachment of attachments) {
    const link = document.createElement('a'); link.href = `/api/review/attachments/${encodeURIComponent(attachment.id)}`;
    link.textContent = attachment.filename; link.rel = 'noopener'; list.append(link);
  }
  container.append(list);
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
  actions.append(smallButton('ตอบกลับ', 'reply', comment.id));
  const thumb = comment.reactions?.find(reaction => reaction.emoji === '👍');
  actions.append(smallButton(`👍${thumb?.count ? ` ${thumb.count}` : ''}`, 'react', comment.id, { emoji: '👍', active: String(!thumb?.reacted) }));
  if (comment.can_edit) actions.append(smallButton('แก้ไข', 'edit', comment.id), smallButton('ลบ', 'delete', comment.id));
  if (model.capabilities.complete_root && !comment.deleted_at) {
    actions.append(smallButton(comment.completed_at ? 'เปิดอีกครั้ง' : 'ทำเสร็จแล้ว', comment.completed_at ? 'reopen' : 'complete', comment.id));
  }
  item.append(header, body);
  appendAttachments(item, comment.attachments);
  item.append(actions);
  if (comment.replies?.length) {
    const replies = document.createElement('ol'); replies.className = 'review-replies';
    for (const reply of comment.replies) {
      const li = document.createElement('li');
      const strong = document.createElement('strong'); strong.textContent = reply.author_name || 'สมาชิก';
      const text = document.createElement('p'); text.textContent = reply.deleted_at ? 'ข้อความนี้ถูกลบแล้ว' : reply.body || '';
      li.append(strong, text);
      appendAttachments(li, reply.attachments);
      if (reply.can_edit) {
        const replyActions = document.createElement('div'); replyActions.className = 'review-thread-actions';
        replyActions.append(smallButton('แก้ไข', 'edit', reply.id), smallButton('ลบ', 'delete', reply.id)); li.append(replyActions);
      }
      replies.append(li);
    }
    item.append(replies);
  }
  return item;
}

function renderComments() {
  if (!model) return;
  const people = new Map();
  for (const root of model.roots) {
    people.set(root.author_id, root.author_name || 'สมาชิก');
    for (const reply of root.replies ?? []) people.set(reply.author_id, reply.author_name || 'สมาชิก');
  }
  const personValue = byId('review-person-filter').value;
  const personOptions = [new Option('ทุกคน', 'all'), ...[...people].map(([id, name]) => new Option(name, id))];
  byId('review-person-filter').replaceChildren(...personOptions);
  byId('review-person-filter').value = people.has(personValue) ? personValue : 'all';
  let roots = model.roots.filter(commentMatches);
  if (byId('review-sort').value === 'newest') roots = [...roots].reverse();
  threads.replaceChildren(...roots.map(commentItem));
  byId('review-thread-state').textContent = roots.length ? '' : 'ยังไม่มีคอมเมนต์ที่ตรงกับตัวกรอง';
  byId('review-load-more').hidden = !model.hasMoreRoots;
  const root = selectedRoot();
  const labels = { root: 'คอมเมนต์ที่เฟรมปัจจุบัน', reply: `ตอบกลับ ${root?.author_name ?? ''}`, edit: 'แก้ไขคอมเมนต์' };
  byId('review-composer-mode').textContent = labels[composerMode.operation];
  byId('review-comment-submit').disabled = mutating || (composerMode.operation === 'root' && !model.capabilities.create_root) || (composerMode.operation === 'reply' && !root);
  for (const id of ['review-annotation-point','review-annotation-rect','review-annotation-freehand','review-annotation-clear']) {
    byId(id).disabled = composerMode.operation !== 'root' || !model.capabilities.create_root;
  }
  renderDecision();
}

function renderFields() {
  const media = model.scope.media;
  const values = [
    ['สถานะ', model.scope.status], ['ฉบับ', model.scope.revision_number], ['ไฟล์', media.filename],
    ['ขนาด', `${(media.byte_size / 1024 / 1024).toFixed(1)} MiB`],
    ['ภาพ', `${media.media_probe.width} × ${media.media_probe.height}`],
    ['เฟรมเรต', `${media.media_probe.fps_num}/${media.media_probe.fps_den} fps`],
    ...Object.entries(model.scope.fields ?? {}),
  ];
  const fragment = document.createDocumentFragment();
  for (const [label, value] of values) {
    const dt = document.createElement('dt'); dt.textContent = label;
    const dd = document.createElement('dd'); dd.textContent = value ?? '—';
    fragment.append(dt, dd);
  }
  byId('review-fields').replaceChildren(fragment);
  const form = byId('review-fields-form'); form.hidden = !model.capabilities.edit_fields;
  for (const input of form.elements) if (input.name) input.value = model.scope.fields?.[input.name] ?? '';
}

function renderDecision() {
  const footer = byId('review-decision-footer');
  footer.hidden = !model?.capabilities?.decide || !model.decision;
  if (footer.hidden) return;
  const count = Number(model.decision.blocking_count ?? 0);
  byId('review-blocking-count').textContent = count ? `เหลือ ${count} จุดที่ต้องแก้ก่อนอนุมัติ` : 'ไม่มีจุดที่ต้องแก้ค้างอยู่';
  byId('review-approve').disabled = mutating || count > 0;
  const selected = byId('review-return-root').value;
  const options = [new Option('เลือกคอมเมนต์', ''), ...model.roots.filter(root => !root.deleted_at)
    .map(root => new Option(`${smpteTimecode(root.frame_index, probe())} · ${String(root.body ?? '').slice(0, 60)}`, root.id))];
  byId('review-return-root').replaceChildren(...options);
  if (model.roots.some(root => root.id === selected)) byId('review-return-root').value = selected;
}

function render() {
  byId('review-title').textContent = model.scope.media.filename;
  byId('review-project').textContent = `Project ${model.scope.project_id.slice(0, 8)} · Stage ${model.scope.stage_id.slice(0, 8)}`;
  if (!byId('review-revision-select').dataset.loaded) byId('review-revision-select').innerHTML = `<option>ฉบับ ${model.scope.revision_number}</option>`;
  byId('review-back').href = '/workflows.html?project=' + encodeURIComponent(model.scope.project_id);
  renderComments(); renderMarkers(); renderAnnotation(); renderFields(); updatePlayback();
}

async function loadRevisions(scope) {
  const detail = await request('/workflows/' + encodeURIComponent(scope.project_id));
  if (detail.id !== scope.project_id || model.scope.id !== scope.id) return;
  const submissions = detail.runtime?.stages?.find(item => item.id === scope.stage_id)?.submissions;
  if (!Array.isArray(submissions)) return;
  const revisions = submissions.filter(item => uuid.test(item.id) && uuid.test(item.review_artifact_id) &&
    item.artifact_ids?.includes(item.review_artifact_id) && Number.isSafeInteger(item.revision));
  if (!revisions.some(item => item.id === scope.submission_id && item.review_artifact_id === scope.artifact_id) || revisions.length < 2) return;
  const main = byId('review-revision-select');
  const other = byId('review-compare-select');
  main.replaceChildren();
  other.replaceChildren(new Option('เลือกฉบับเพื่อเทียบ', ''));
  for (const item of revisions.slice().reverse()) {
    const url = new URL('/review.html', location.origin);
    url.search = new URLSearchParams({project:scope.project_id, stage:scope.stage_id, submission:item.id, artifact:item.review_artifact_id});
    const current = item.id === scope.submission_id;
    const title = 'ฉบับที่ ' + item.revision;
    main.add(new Option(title, url.href, current, current));
    if (!current) other.add(new Option(title, url.href));
  }
  main.disabled = false;
  main.dataset.loaded = 'true';
  main.onchange = () => {
    if (main.value) location.assign(main.value);
  };
  other.hidden = false;
  const link = byId('review-compare-link');
  link.closest('label').hidden = true;
  byId('review-compare-form').querySelector('button[type=submit]').hidden = true;
  other.onchange = () => {
    if (!other.value) { byId('review-compare-close').click(); return; }
    byId('review-compare-link').value = other.value;
    byId('review-compare-form').requestSubmit();
  };
}

let compareGeneration = 0;
let compareTimer;
let lastCompareSeek = null;
let waitingForCompare = false;
let compareLabel = '';
const compareVideo = byId('review-compare-video');
function cancelCompareWait() {
  if (!waitingForCompare) return;
  waitingForCompare = false;
  byId('review-compare-status').textContent = compareLabel;
  updatePlayback();
}
function togglePlayback() {
  if (waitingForCompare) return cancelCompareWait();
  if (video.paused) video.play().catch(error => {
    if (error.name !== 'AbortError') showError(error);
  });
  else video.pause();
}
function closeCompare() {
  cancelCompareWait();
  const picker = byId('review-compare-select');
  if (picker) picker.value = '';
  compareGeneration++;
  clearTimeout(compareTimer);
  compareVideo.pause(); compareVideo.removeAttribute('src'); compareVideo.load(); compareVideo.hidden = true;
}
function syncCompare() {
  if (compareVideo.hidden) return;
  const duration = compareVideo.duration;
  const atEnd = Number.isFinite(duration) && video.currentTime >= duration;
  if (!video.paused && !video.seeking && video.readyState >= 3 && !atEnd && compareVideo.readyState < 3) {
    waitingForCompare = true;
    video.pause();
    compareVideo.pause();
    byId('review-compare-status').textContent = 'กำลังรอฉบับเปรียบเทียบ กดหยุดเพื่อยกเลิกการเล่นต่อ';
  }
  if (compareVideo.readyState < 1) { lastCompareSeek = null; return; }
  const time = Number.isFinite(duration) ? Math.min(video.currentTime, duration) : video.currentTime;
  const drift = time - compareVideo.currentTime;
  const error = Math.abs(drift);
  const buffering = video.readyState < 3 || video.seeking;
  const seek = video.paused || buffering || error > 0.10;
  // Browsers can snap a seek to frame zero. Retrying the same position
  // on every canplay restarts seeking and prevents the pair from resuming.
  if (!seek) lastCompareSeek = null;
  if (seek && error > 0.001 && lastCompareSeek !== time) {
    lastCompareSeek = time;
    compareVideo.currentTime = time;
  }
  if (waitingForCompare && !video.seeking && (atEnd || (!compareVideo.seeking && compareVideo.readyState >= 3))) {
    cancelCompareWait();
    if (video.ended || video.error) return;
    // Start both clocks together instead of waiting for a queued playing event.
    if (video.paused) togglePlayback();
    if (!video.paused && video.readyState >= 3 && !atEnd && compareVideo.paused) {
      compareVideo.play().catch(() => {});
    }
    return;
  }
  // The muted player can correct small clock offsets without a visible keyframe jump.
  const correction = !seek && error > 0.008 ? Math.max(-0.08, Math.min(0.08, drift * 2)) : 0;
  const rate = video.playbackRate + correction;
  if (compareVideo.playbackRate !== rate) compareVideo.playbackRate = rate;
  if (video.paused || buffering || atEnd) compareVideo.pause();
  else if (compareVideo.paused) compareVideo.play().catch(() => {});
}
async function openCompare(value, renew = false) {
  if (!renew) {
    closeCompare();
    const picker = byId('review-compare-select');
    if (picker) picker.value = value;
  }
  const generation = compareGeneration;
  const link = new URL(value, location.href);
  if (link.origin !== location.origin || link.pathname !== '/review.html') throw new Error('กรุณาใช้ลิงก์ตรวจวิดีโอจากระบบนี้');
  const q = link.searchParams;
  if (['project','submission','stage','artifact'].some(k => q.getAll(k).length !== 1 || !uuid.test(q.get(k) ?? '')) ||
      q.get('project').toLowerCase() !== model.scope.project_id || q.get('stage').toLowerCase() !== model.scope.stage_id ||
      q.get('submission').toLowerCase() === model.scope.submission_id) throw new Error('เลือกฉบับอื่นในโครงการและขั้นตอนเดียวกัน');
  const params = new URLSearchParams({project:q.get('project'), submission:q.get('submission'), stage:q.get('stage'), artifact:q.get('artifact')});
  const other = await request('/review/resolve?' + params);
  if (generation !== compareGeneration) return;
  if (other.scope?.project_id !== model.scope.project_id || other.scope?.stage_id !== model.scope.stage_id ||
      other.scope?.submission_id !== q.get('submission').toLowerCase() || other.scope?.artifact_id !== q.get('artifact').toLowerCase()) throw new Error('ข้อมูลฉบับเปรียบเทียบไม่ตรงกับลิงก์');
  const ticket = await request(`/review/scopes/${other.scope.id}/media-ticket`, 'POST', {action:'stream'});
  if (generation !== compareGeneration) return;
  if (ticket.artifact_id !== other.scope.artifact_id) throw new Error('ไฟล์ไม่ตรงกับฉบับที่เลือก');
  const response = await fetch(`${ticket.agent_origin}/v1/media/${encodeURIComponent(ticket.artifact_id)}/session`, {
    method:'POST', headers:{authorization:`Bearer ${ticket.ticket}`}, mode:'cors', cache:'no-store', redirect:'error'
  });
  if (!response.ok) throw new Error('เปิดวิดีโอเปรียบเทียบไม่ได้');
  const session = await response.json();
  if (generation !== compareGeneration) return;
  if (typeof session.url !== 'string' || !session.url.startsWith(ticket.agent_origin + '/v1/playback/') ||
      !Number.isSafeInteger(session.expires_at) || session.expires_at * 1000 <= Date.now()) throw new Error('สิทธิ์ดูวิดีโอไม่ถูกต้องหรือหมดอายุ');
  const picker = byId('review-compare-select');
  if (picker) picker.value = link.href;
  video.preload = 'auto';
  compareVideo.preload = 'auto';
  lastCompareSeek = null;
  compareVideo.src = session.url; compareVideo.hidden = false; compareVideo.load();
  clearTimeout(compareTimer);
  compareTimer = setTimeout(() => {
    if (generation !== compareGeneration) return;
    openCompare(value, true).catch(() => {
      if (generation !== compareGeneration) return;
      closeCompare();
      byId('review-compare-status').textContent = 'ต่ออายุการดูไม่ได้ กรุณาเลือกฉบับอีกครั้ง';
    });
  }, Math.max(1000, session.expires_at * 1000 - Date.now() - 30_000));
  compareLabel = 'กำลังเทียบกับฉบับที่ ' + other.scope.revision_number;
  byId('review-compare-status').textContent = compareLabel;
  syncCompare();
}
byId('review-compare-form').addEventListener('submit', event => {
  event.preventDefault(); byId('review-compare-status').textContent='กำลังโหลดฉบับเปรียบเทียบ…';
  const pending = openCompare(byId('review-compare-link').value);
  const generation = compareGeneration;
  pending.catch(() => { if (generation === compareGeneration) { closeCompare(); byId('review-compare-status').textContent='เปิดฉบับเปรียบเทียบไม่ได้ ตรวจสอบลิงก์และสิทธิ์ของคุณ'; } });
});
byId('review-compare-close').addEventListener('click', () => { closeCompare(); byId('review-compare-status').textContent='ปิดการเปรียบเทียบแล้ว'; });
for (const event of ['timeupdate','play','pause','seeking','seeked','ratechange','ended']) video.addEventListener(event, syncCompare);
video.addEventListener('waiting', () => compareVideo.pause());
video.addEventListener('playing', syncCompare);
compareVideo.addEventListener('loadedmetadata', syncCompare);
compareVideo.addEventListener('waiting', syncCompare);
compareVideo.addEventListener('canplay', syncCompare);
compareVideo.addEventListener('error', () => { closeCompare(); byId('review-compare-status').textContent='โหลดวิดีโอไม่สำเร็จ ลองเปิดอีกครั้ง'; });
window.addEventListener('pagehide', closeCompare);

async function exchangeMedia(action) {
  const ticket = await request(`/review/scopes/${model.scope.id}/media-ticket`, 'POST', { action });
  const response = await fetch(`${ticket.agent_origin}/v1/media/${encodeURIComponent(ticket.artifact_id)}/session`, {
    method: 'POST', headers: { authorization: `Bearer ${ticket.ticket}` }, mode: 'cors', cache: 'no-store',
  });
  if (!response.ok) throw new Error('บริการวิดีโอไม่พร้อมใช้งาน');
  const session = await response.json();
  if (typeof session.url !== 'string' || !session.url.startsWith(ticket.agent_origin + '/v1/playback/') ||
      !Number.isSafeInteger(session.expires_at) || session.expires_at * 1000 <= Date.now()) throw new Error('Media session ไม่ถูกต้อง');
  return { url: session.url, expiresAt: session.expires_at };
}

async function loadPoster() {
  const scope = model.scope;
  const ticket = await request(`/review/scopes/${scope.id}/media-ticket`, 'POST', { action: 'poster' });
  if (ticket.artifact_id !== scope.artifact_id) throw new Error('Media poster ไม่ตรงกับฉบับที่เปิด');
  const response = await fetch(`${ticket.agent_origin}/v1/artifacts/${encodeURIComponent(scope.artifact_id)}/poster`, {
    headers: { authorization: `Bearer ${ticket.ticket}` }, mode: 'cors', cache: 'no-store', redirect: 'error',
  });
  if (!response.ok || response.headers.get('content-type') !== 'image/jpeg') return;
  const blob = await response.blob();
  if (!blob.size || blob.size > 1024 * 1024 || model?.scope.id !== scope.id) return;
  posterUrl = URL.createObjectURL(blob);
  video.poster = posterUrl;
}

function scheduleMediaRefresh(expiresAt) {
  clearTimeout(mediaRefreshTimer);
  const delay = Math.max(1000, expiresAt * 1000 - Date.now() - 30_000);
  mediaRefreshTimer = setTimeout(() => renewMedia(true).catch(handleMediaFailure), delay);
}

async function loadMedia({ preserve = false } = {}) {
  const generation = ++mediaGeneration;
  const position = preserve && Number.isFinite(video.currentTime) ? video.currentTime : 0;
  const resume = preserve && !video.paused;
  const session = await exchangeMedia('stream');
  if (generation !== mediaGeneration) return;
  video.src = session.url;
  if (preserve) video.addEventListener('loadedmetadata', () => {
    video.currentTime = Math.min(position, video.duration || position);
    if (resume) video.play().catch(() => {});
  }, { once: true });
  video.load();
  scheduleMediaRefresh(session.expiresAt);
}

function renewMedia(preserve = true) {
  if (mediaRenewal) return mediaRenewal;
  mediaRenewal = loadMedia({ preserve }).finally(() => { mediaRenewal = null; });
  return mediaRenewal;
}

function handleMediaFailure(error = new Error('เปิดวิดีโอไม่สำเร็จ')) {
  if (mediaFailureCount >= 3) { showError(error); return; }
  const delay = [0, 1000, 3000][mediaFailureCount++];
  clearTimeout(mediaRetryTimer);
  mediaRetryTimer = setTimeout(() => renewMedia(true).catch(handleMediaFailure), delay);
}

async function mutate(operation, payload) {
  if (mutating) return;
  const before = findComment(payload.comment_id ?? payload.id);
  mutating = true; renderComments();
  try {
    const envelope = mutationKeys.envelope(operation, payload, model.version);
    const result = await request(`/review/scopes/${model.scope.id}/mutations`, 'POST', {
      version: envelope.version, operation, payload, request_id: envelope.requestId,
    });
    if (operation === 'cursor') {
      model.readCursor = Math.max(model.readCursor, Number(result.result?.event_cursor ?? payload.event_cursor ?? 0));
      model.unreadCount = Math.max(0, model.cursor - model.readCursor);
    } else {
      const historicalReplay = Number(result.event_cursor) <= model.cursor;
      let changed = result.result?.comment;
      if (historicalReplay && changed?.id) {
        const current = await request(`/review/scopes/${model.scope.id}/hydrate`, 'POST', { ids: [changed.id] });
        changed = current.comments?.[0];
      }
      if (!changed && result.result?.comment_id) {
        const hydrated = await request(`/review/scopes/${model.scope.id}/hydrate`, 'POST', { ids: [result.result.comment_id] });
        changed = hydrated.comments?.[0];
      }
      const nextVersion = Math.max(model.version, Number(result.scope_version));
      const nextCursor = Math.max(model.cursor, Number(result.event_cursor));
      if (changed) {
        model = mergeHydratedComments(model, [changed], nextVersion, nextCursor);
        if (model.decision && !historicalReplay) model.decision = {
          ...model.decision,
          blocking_count: Math.max(0, Number(model.decision.blocking_count ?? 0) + blockingDelta(before, changed)),
        };
      } else {
        model.version = nextVersion;
        model.cursor = nextCursor;
      }
    }
    mutationKeys.acknowledge(operation, payload);
    render(); return result;
  } catch (error) {
    if (Number(error?.status) >= 400 && Number(error?.status) < 500) mutationKeys.acknowledge(operation, payload);
    if (error.status === 409 && operation !== 'cursor') await reloadSnapshot();
    throw error;
  } finally { mutating = false; renderComments(); }
}

async function digestFile(file) {
  const bytes = await file.arrayBuffer();
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [...digest].map(value => value.toString(16).padStart(2, '0')).join('');
}

async function uploadAttachments(commentId, attachments) {
  for (const attachment of attachments) {
    const { id, file } = attachment;
    if (file.size < 1 || file.size > 20 * 1024 * 1024) throw new Error(`${file.name}: ไฟล์ต้องไม่เกิน 20 MiB`);
    const reserved = await request(`/review/scopes/${model.scope.id}/comments/${commentId}/attachments`, 'POST', {
      id, filename: file.name, mime_type: file.type, byte_size: file.size, sha256_hex: await digestFile(file),
    });
    if (reserved.committed === true && reserved.attachment?.id === id) continue;
    if (typeof reserved.upload_url !== 'string') throw new Error(`${file.name}: ระบบไม่ยืนยันจุดอัปโหลด`);
    const response = await fetch(reserved.upload_url, { method: 'PUT', credentials: 'same-origin', headers: { 'content-type': file.type }, body: file });
    if (!response.ok) throw new Error(`${file.name}: อัปโหลดไม่สำเร็จ`);
  }
}

function localVideoPoint(event) {
  const bounds = stage.getBoundingClientRect();
  const content = videoContentRect({ width: bounds.width, height: bounds.height }, probe().width, probe().height);
  return normalizedVideoPoint({ x: event.clientX - bounds.left, y: event.clientY - bounds.top }, content);
}

function selectAnnotationTool(tool) {
  annotationTool = annotationTool === tool ? null : tool;
  cancelCompareWait();
  video.pause();
  byId('review-annotation-layer').dataset.drawing = String(Boolean(annotationTool));
  for (const candidate of ['point','rect','freehand']) byId(`review-annotation-${candidate}`).setAttribute('aria-pressed', String(candidate === annotationTool));
}

function beginAnnotation(event) {
  if (!annotationTool || composerMode.operation !== 'root') return;
  const point = localVideoPoint(event); if (!point) return;
  event.currentTarget.setPointerCapture?.(event.pointerId);
  annotationStart = point;
  pendingAnnotation = annotationTool === 'point' ? { type: 'point', ...point }
    : annotationTool === 'rect' ? { type: 'rect', ...point, width: .001, height: .001 }
      : { type: 'freehand', points: [[point.x, point.y], [point.x, point.y]] };
  renderAnnotation();
}

function moveAnnotation(event) {
  if (!annotationStart || !pendingAnnotation || !event.currentTarget.hasPointerCapture?.(event.pointerId)) return;
  const point = localVideoPoint(event); if (!point) return;
  if (pendingAnnotation.type === 'rect') {
    const x = Math.min(annotationStart.x, point.x); const y = Math.min(annotationStart.y, point.y);
    pendingAnnotation = { type: 'rect', x, y, width: Math.max(.001, Math.abs(point.x - annotationStart.x)), height: Math.max(.001, Math.abs(point.y - annotationStart.y)) };
  } else if (pendingAnnotation.type === 'freehand' && pendingAnnotation.points.length < 500) pendingAnnotation.points.push([point.x, point.y]);
  renderAnnotation();
}

function endAnnotation() { annotationStart = null; }

async function refreshDelta({ signal } = {}) {
  let hasMore = true;
  let applied = false;
  while (hasMore) {
    const delta = await request(`/review/scopes/${model.scope.id}/delta?after=${model.cursor}&limit=100`, 'GET', undefined, { signal });
    const events = delta.events ?? [];
    const caughtUp = delta.has_more !== true && Number(delta.next_cursor) === Number(delta.event_cursor);
    const appliedVersion = caughtUp ? Number(delta.scope_version) : model.version;
    if (events.some(event => event.type === 'fields_changed')) { await reloadSnapshot(); return true; }
    const ids = [...new Set(events.map(event => event.comment_id).filter(Boolean))];
    if (ids.length) {
      const hydrated = await request(`/review/scopes/${model.scope.id}/hydrate`, 'POST', { ids }, { signal });
      model = mergeHydratedComments(model, hydrated.comments, appliedVersion, delta.next_cursor);
      if (model.decision) {
        const state = await request(`/review/scopes/${model.scope.id}?limit=1&replies=0`, 'GET', undefined, { signal });
        if (state.decision) model.decision = { ...model.decision, blocking_count: Number(state.decision.blocking_count ?? 0) };
      }
      applied = true;
    } else {
      model.version = appliedVersion;
      model.cursor = delta.next_cursor;
    }
    hasMore = delta.has_more === true;
  }
  if (applied) render();
  if (model.cursor > model.readCursor && !mutating) mutate('cursor', { event_cursor: model.cursor }).catch(() => {});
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

async function submitDecision(decision) {
  if (mutating || !model.decision) return;
  const rootId = byId('review-return-root').value;
  const reason = byId('review-return-reason').value.trim();
  if (decision === 'return' && (!rootId || !reason)) { byId('review-decision-feedback').textContent = 'เลือกคอมเมนต์และระบุเหตุผลก่อนส่งกลับแก้ไข'; return; }
  const payload = { decision, reason, ...(decision === 'return' ? { root_id: rootId } : {}) };
  const requestId = mutationKeys.for('decision', payload);
  mutating = true; renderComments();
  try {
    await request(`/review/scopes/${model.scope.id}/decision`, 'POST', { ...payload, request_id: requestId });
    mutationKeys.acknowledge('decision', payload); byId('review-decision-feedback').textContent = decision === 'approve' ? 'อนุมัติแล้ว' : 'ส่งกลับให้ผู้ตัดต่อแล้ว';
    await reloadSnapshot();
  } catch (error) {
    if (Number(error?.status) >= 400 && Number(error?.status) < 500) mutationKeys.acknowledge('decision', payload);
    byId('review-decision-feedback').textContent = error.message;
  } finally { mutating = false; renderComments(); }
}

function bind() {
  byId('review-play').addEventListener('click', togglePlayback);
  byId('review-big-play').addEventListener('click', togglePlayback);
  byId('review-frame-back').addEventListener('click', () => setFrame(currentFrame() - 1));
  byId('review-frame-next').addEventListener('click', () => setFrame(currentFrame() + 1));
  byId('review-volume').addEventListener('input', event => { video.volume = Number(event.target.value); });
  byId('review-speed').addEventListener('change', event => { video.playbackRate = Number(event.target.value); });
  byId('review-fullscreen').addEventListener('click', () => stage.requestFullscreen?.());
  byId('review-download').addEventListener('click', async () => {
    try { window.location.assign((await exchangeMedia('download')).url); } catch (error) { showError(error); }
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
    const id = button.dataset.commentId; const comment = findComment(id); if (!comment) return;
    if (button.dataset.action === 'select') chooseComment(id);
    if (button.dataset.action === 'reply') { chooseComment(id); composerMode = { operation: 'reply', commentId: id }; renderComments(); byId('review-comment-body').focus(); }
    if (button.dataset.action === 'edit') { composerMode = { operation: 'edit', commentId: id }; byId('review-comment-body').value = comment.body ?? ''; renderComments(); byId('review-comment-body').focus(); }
    if (button.dataset.action === 'delete') mutate('delete', { comment_id: id }).catch(showError);
    if (['complete', 'reopen'].includes(button.dataset.action)) mutate(button.dataset.action, { comment_id: id }).catch(showError);
    if (button.dataset.action === 'react') mutate('react', { comment_id: id, emoji: button.dataset.emoji, active: button.dataset.active === 'true' }).catch(showError);
  });
  for (const id of ['review-search', 'review-filter', 'review-person-filter', 'review-type-filter', 'review-sort']) byId(id).addEventListener('input', renderComments);
  byId('review-load-more').addEventListener('click', () => loadMore().catch(showError));
  composer.addEventListener('submit', async event => {
    event.preventDefault();
    const body = byId('review-comment-body').value.trim(); if (!body) return;
    const root = selectedRoot();
    const operation = composerMode.operation;
    const files = [...byId('review-attachment-input').files];
    const signature = JSON.stringify([operation, composerMode.commentId, body, files.map(file => [file.name, file.size, file.lastModified])]);
    if (!composerAttempt || composerAttempt.signature !== signature) {
      const commentId = operation === 'edit' ? composerMode.commentId : crypto.randomUUID();
      composerAttempt = {
        signature,
        commentId,
        payload: operation === 'root'
          ? { id: commentId, body, frame_ms: Math.round(video.currentTime * 1000), frame_index: currentFrame(), blocking: true, annotation: pendingAnnotation }
          : operation === 'reply' ? { id: commentId, parent_id: root?.id, body } : { comment_id: commentId, body },
        attachments: files.map(file => ({ id: crypto.randomUUID(), file })),
        posted: false,
      };
    }
    try {
      if (!composerAttempt.posted) {
        await mutate(operation, composerAttempt.payload);
        composerAttempt.posted = true;
      }
      if (composerAttempt.attachments.length) {
        await uploadAttachments(composerAttempt.commentId, composerAttempt.attachments);
        await reloadSnapshot();
      }
      byId('review-comment-body').value = ''; byId('review-attachment-input').value = ''; pendingAnnotation = null;
      composerAttempt = null;
      composerMode = { operation: model.capabilities.create_root ? 'root' : 'reply', commentId: model.selectedId };
      byId('review-composer-feedback').textContent = 'บันทึกแล้ว'; render();
    }
    catch (error) { byId('review-composer-feedback').textContent = error.message; }
  });
  byId('review-attachment-input').addEventListener('change', event => {
    const files = [...event.target.files];
    if (files.length > 5) { event.target.value = ''; byId('review-composer-feedback').textContent = 'แนบได้ไม่เกิน 5 ไฟล์'; }
    byId('review-attachment-list').replaceChildren(...files.slice(0, 5).map(file => { const item = document.createElement('li'); item.textContent = `${file.name} · ${(file.size / 1024 / 1024).toFixed(1)} MiB`; return item; }));
  });
  for (const tool of ['point','rect','freehand']) byId(`review-annotation-${tool}`).addEventListener('click', () => selectAnnotationTool(tool));
  byId('review-annotation-clear').addEventListener('click', () => { pendingAnnotation = null; selectAnnotationTool(annotationTool); renderAnnotation(); });
  const layer = byId('review-annotation-layer');
  layer.addEventListener('pointerdown', beginAnnotation); layer.addEventListener('pointermove', moveAnnotation);
  layer.addEventListener('pointerup', endAnnotation); layer.addEventListener('pointercancel', endAnnotation);
  byId('review-fields-form').addEventListener('submit', async event => {
    event.preventDefault();
    const fields = Object.fromEntries([...new FormData(event.currentTarget)].filter(([, value]) => String(value).trim()).map(([key, value]) => [key, String(value).trim()]));
    const payload = { fields };
    const envelope = mutationKeys.envelope('fields', payload, model.version);
    try {
      const result = await request(`/review/scopes/${model.scope.id}/fields`, 'POST', {
        version: envelope.version, fields, request_id: envelope.requestId,
      });
      mutationKeys.acknowledge('fields', payload);
      if (Number(result.event_cursor) > model.cursor) {
        model.version = result.scope_version; model.cursor = result.event_cursor; model.scope.fields = result.result.fields;
      }
      byId('review-fields-feedback').textContent = 'บันทึกแล้ว'; renderFields();
    } catch (error) { if (Number(error?.status) >= 400 && Number(error?.status) < 500) mutationKeys.acknowledge('fields', payload); byId('review-fields-feedback').textContent = error.message; }
  });
  byId('review-approve').addEventListener('click', () => submitDecision('approve'));
  byId('review-return').addEventListener('click', () => submitDecision('return'));
  for (const event of ['timeupdate', 'play', 'pause', 'seeked', 'loadedmetadata']) video.addEventListener(event, updatePlayback);
  window.addEventListener('resize', renderAnnotation);
  video.addEventListener('canplay', () => {
    mediaFailureCount = 0; clearTimeout(mediaRetryTimer);
    stage.dataset.ready = 'true'; byId('review-download').disabled = false;
  });
  video.addEventListener('error', () => handleMediaFailure());
  document.addEventListener('keydown', event => {
    if (event.target.matches('input, textarea, select, button')) return;
    if (event.code === 'Space') { event.preventDefault(); togglePlayback(); }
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
  const stageId = query.get('stage');
  const artifactId = query.get('artifact');
  const rootId = query.get('root');
  if (!uuid.test(projectId ?? '') || !uuid.test(submissionId ?? '') ||
      ['project', 'submission', 'stage', 'artifact', 'root'].some(key => query.getAll(key).length > 1) ||
      ((stageId !== null || artifactId !== null || rootId !== null) && (!uuid.test(stageId ?? '') || !uuid.test(artifactId ?? ''))) ||
      (rootId !== null && !uuid.test(rootId))) {
    throw new Error('ลิงก์ Review ไม่ถูกต้อง');
  }
  const scopeQuery = new URLSearchParams({ project: projectId, submission: submissionId });
  if (stageId) { scopeQuery.set('stage', stageId); scopeQuery.set('artifact', artifactId); }
  const snapshot = await request('/review/resolve?' + scopeQuery);
  if (snapshot.scope?.project_id !== projectId.toLowerCase() || snapshot.scope?.submission_id !== submissionId.toLowerCase() ||
      (stageId && (snapshot.scope?.stage_id !== stageId.toLowerCase() || snapshot.scope?.artifact_id !== artifactId.toLowerCase()))) {
    throw new Error('เปิดขอบเขต Review ที่ระบุไม่ได้');
  }
  model = createReviewModel(snapshot);
  composerMode = { operation: model.capabilities.create_root ? 'root' : 'reply', commentId: model.selectedId };
  render();
  byId('review-app').setAttribute('aria-busy', 'false');
  setConnection('เรียลไทม์', 'live');
  refresh = window.startAutoRefresh({
    areas: ['review'], scopeId: model.scope.id, interval: 15000,
    canRefresh: () => !mutating && !document.hidden,
    refresh: refreshDelta,
    onError(error) { setConnection('ขาดการเชื่อมต่อ · กำลังลองใหม่', 'offline'); if (!navigator.onLine) return; console.warn(error); },
  });
  loadRevisions(model.scope).catch(() => {});
  loadPoster().catch(() => {});
  renewMedia(false).catch(handleMediaFailure);
  window.addEventListener('pagehide', event => { if (posterUrl && !event.persisted) URL.revokeObjectURL(posterUrl); });
  if (rootId) {
    const id = rootId.toLowerCase();
    try {
      if (!model.roots.some(root => root.id === id)) {
        const hydrated = await request(`/review/scopes/${model.scope.id}/hydrate`, 'POST', { ids: [id] });
        const root = hydrated.comments?.find(item => item.id === id && !item.parent_id && !item.deleted_at);
        if (root) model = mergeHydratedComments(model, [root], hydrated.scope_version, hydrated.event_cursor);
      }
      if (!model.roots.some(root => root.id === id && !root.deleted_at)) throw new Error('คอมเมนต์ที่อ้างถึงไม่พร้อมเปิด');
      chooseComment(id, video.readyState >= 1);
      if (video.readyState < 1) video.addEventListener('loadedmetadata', () => {
        if (model.selectedId === id) chooseComment(id);
      }, { once: true });
    } catch (error) { showError(error); }
  }
}

boot().catch(error => { byId('review-app').setAttribute('aria-busy', 'false'); setConnection('เปิดไม่สำเร็จ', 'offline'); showError(error); });
