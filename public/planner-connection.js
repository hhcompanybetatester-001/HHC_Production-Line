let planVersion;
let savePending = false;
let saveInProgress = false;
let plannerSavePromise;
let plannerSaveUnconfirmed = false;
let planError = null;
let allowedPlannerTabs = new Set();
let accountDirectory;
let canManageAccounts = false;
let plannerLoading = false;
let plannerBaseline;
let loadedPlannerRange;
let plannerExportTablesAllowed = [];
let plannerStatusChanges = [];
let plannerReadGeneration = 0;
let plannerResponseFingerprint;
let plannerAutoRefresh;
let plannerNativeDrag = false;
let plannerDragListenersInstalled = false;
let plannerAutoRefreshFailed = false;

function canAutoRefreshPlanner() {
  if (!ready || !loadedPlannerRange || plannerLoading || savePending || saveInProgress || planError) return false;
  return !document.hidden && !plannerHasDraft();
}

function plannerHasDraft() {
  if (!$('mod').classList.contains('hid') || SD || SDRAG || WS || EHD || RHD || MVD || plannerNativeDrag) return true;
  const focused = document.activeElement;
  // These persistent toolbar controls only filter the view; rv() preserves their
  // values. Keeping focus after selecting a filter must not suspend live updates.
  if (['md', 'sub', 'fst', 'ftag', 'cb', 'q', 'wcat', 'wpp', 'tm-group-filter'].includes(focused?.id)) return false;
  return Boolean(focused?.matches('input, textarea, select, [contenteditable="true"]'));
}

function plannerAutoRefreshError(error) {
  if (savePending || saveInProgress || planError) return;
  if (error.status === 401) {
    ready = false;
    $('workspace').hidden = true;
    plannerAutoRefresh?.stop();
    location.replace('/');
    return;
  }
  if (error.status === 403) {
    ready = false;
    $('workspace').hidden = true;
    for (const id of ['stbtn', 'channel-menu', 'exportTables', 'recoverClip']) $(id).hidden = true;
    showPlannerStatus('สิทธิ์การเข้าถึงเปลี่ยนแล้ว', 'กรุณาโหลดแพลนล่าสุดเพื่อตรวจสิทธิ์อีกครั้ง', true);
    return;
  }
  if (savePending || saveInProgress || planError || plannerLoading) return;
  plannerAutoRefreshFailed = true;
  $('savest').textContent = 'โหลดอัตโนมัติไม่สำเร็จ · กำลังลองใหม่';
}

function refreshPlannerFilterOptions() {
  const mode = $('md').value;
  if (!['type', 'ch'].includes(mode)) return;
  const select = $('sub');
  const selected = select.value;
  const items = mode === 'type' ? S.t : S.ch;
  const options = items.map(item => {
    const option = document.createElement('option');
    option.value = item.id;
    option.textContent = item.n;
    return option;
  });
  if (selected && !items.some(item => item.id === selected)) {
    const missing = document.createElement('option');
    missing.value = selected;
    missing.textContent = 'ไม่พบรายการที่เลือกในข้อมูลล่าสุด';
    missing.disabled = true;
    options.unshift(missing);
  }
  select.replaceChildren(...options);
  if (selected) select.value = selected;
}

async function refreshPlannerAutomatically({ signal } = {}) {
  if (!canAutoRefreshPlanner()) return false;
  const tab = view;
  const range = loadedPlannerRange.slice();
  const version = planVersion;
  const generation = plannerReadGeneration;
  const unchangedContext = () => generation === plannerReadGeneration && tab === view &&
    version === planVersion && range[0] === loadedPlannerRange?.[0] && range[1] === loadedPlannerRange?.[1];
  let result;
  try {
    result = await uatRequest('/planner?' + plannerWindowQuery(tab, range), 'GET', undefined, { signal });
  } catch (error) {
    if (!unchangedContext() || !canAutoRefreshPlanner()) return false;
    throw error;
  }
  // A user may start a draft, save, or navigate while the request is in flight.
  if (!unchangedContext() || !canAutoRefreshPlanner()) return false;
  const fingerprint = JSON.stringify(result);
  if (fingerprint !== plannerResponseFingerprint) {
    const focusKey = document.activeElement?.dataset?.plannerFocus;
    if (!applyPlannerWindow(result, tab, range)) return false;
    refreshPlannerFilterOptions();
    rv();
    if (focusKey) {
      [...$('main').querySelectorAll('[data-planner-focus]')]
        .find(button => button.dataset.plannerFocus === focusKey)?.focus({ preventScroll: true });
    }
    $('savest').textContent = 'อัปเดตอัตโนมัติแล้ว';
  } else if (plannerAutoRefreshFailed) {
    $('savest').textContent = 'อัปเดตอัตโนมัติแล้ว';
  }
  plannerAutoRefreshFailed = false;
  return true;
}

function startPlannerAutoRefresh() {
  if (plannerAutoRefresh) return;
  if (!plannerDragListenersInstalled) {
    document.addEventListener('dragstart', () => { plannerNativeDrag = true; });
    const endDrag = () => { plannerNativeDrag = false; };
    document.addEventListener('dragend', endDrag);
    document.addEventListener('drop', endDrag);
    plannerDragListenersInstalled = true;
  }
  plannerAutoRefresh = window.startAutoRefresh({
    areas: ['planner'],
    refresh: refreshPlannerAutomatically,
    canRefresh: canAutoRefreshPlanner,
    onError: plannerAutoRefreshError,
  });
}

function showPlannerStatus(status, message, reload = false, retry = false) {
  $('savest').textContent = status;
  const box = $('msg');
  box.textContent = message;
  if (reload || retry) {
    const button = document.createElement('button');
    button.textContent = retry ? 'ลองบันทึกรายการค้างทั้งหมด' : 'โหลดแพลนล่าสุด';
    button.style.marginInlineStart = '8px';
    button.addEventListener('click', retry ? resumeSave : verifySync);
    box.append(button);
  }
}

function applyPlannerVersion(result) {
  planVersion = result.version;
  $('recoverClip').hidden = ROLE !== 'admin' || !result.can_restore;
  applyPlannerDirectory(result.directory);
}

function applyPlannerDirectory(directory) {
  if (!directory) return;
  accountDirectory = {
    people: new Map(directory.people.map(person => [person.id, person])),
    assignable: new Set(directory.assignable_ids),
    groups: directory.groups ?? []
  };
  if (!accountDirectory.assignable.has(EDP)) EDP = '';
  PF = PF.filter(id => id === '-' || accountDirectory.assignable.has(id));
}

function plannerTeamGroups() {
  return accountDirectory?.groups ?? [];
}

function plannerPerson(id) {
  return S.pp.find(person => person.id === id) || accountDirectory?.people.get(id);
}

function assignablePeople() {
  if (!accountDirectory) return S.pp;
  return [...accountDirectory.assignable].map(plannerPerson).filter(Boolean);
}

function applyPlannerTabs(tabs) {
  const buttons = [...document.querySelectorAll('[data-planner-tab]')];
  allowedPlannerTabs = new Set(buttons.map(button => button.dataset.plannerTab)
    .filter(code => tabs?.includes(code)));
  buttons.forEach(button => { button.hidden = !allowedPlannerTabs.has(button.dataset.plannerTab); });
}

function monthPlannerRange(date, grid = false) {
  const first = new Date(date.getFullYear(), date.getMonth(), 1);
  if (!grid) return [ymd(first), ymd(new Date(date.getFullYear(), date.getMonth() + 1, 0))];
  const start = addD(ymd(first), -first.getDay());
  return [start, addD(start, 41)];
}

function selectedPlannerRange(tab = view) {
  const current = ymd(new Date());
  if (tab === 'l') return [current, addD(current, 60)];
  if (tab === 'k') return kRange();
  if (tab === 'tm') {
    const day = TMD || current;
    return TMM === 'day' ? [day, day] : monthPlannerRange(pd(day), true);
  }
  return monthPlannerRange(mo, ['c', 'w', 'e', 'ec'].includes(tab));
}

function plannerWindowQuery(tab, range) {
  return new URLSearchParams({ tab, from: range[0], to: range[1] }).toString();
}

function plannerChanges(previous, next) {
  const changes = {};
  const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
  for (const collection of ['t', 'o', 'w', 'ch', 'pp']) {
    const key = row => collection === 'o' ? [row.tid, row.k, row.n || 1].join('|') : row.id;
    const oldRows = new Map(previous[collection].map(row => [key(row), row]));
    const rows = new Map(next[collection].map(row => [key(row), row]));
    const upsert = [...rows.values()].filter(row => !same(row, oldRows.get(key(row))));
    const remove = [...oldRows.keys()].filter(id => !rows.has(id));
    if (upsert.length || remove.length) changes[collection] = { upsert, remove };
  }
  if (!same(previous.st, next.st)) changes.st = next.st;
  if (!same(previous.cfg?.wd, next.cfg?.wd)) changes.cfg = { wd: next.cfg.wd };
  return changes;
}

function remapPlannerStatus(from, to) {
  plannerStatusChanges.push({ from, to });
  for (const items of [S.t, S.o]) {
    items.forEach(item => {
      if (from === null ? item.st && !S.st.some(status => status.n === item.st) : item.st === from) item.st = to;
    });
  }
}

async function readPlannerWindow(tab, range = selectedPlannerRange(tab), { discardPending = false, allowWhileSaving = false } = {}) {
  const generation = ++plannerReadGeneration;
  const version = planVersion;
  const current = () => generation === plannerReadGeneration && version === planVersion &&
    (discardPending || (!savePending && !planError)) && (allowWhileSaving || !saveInProgress);
  if (!current()) return false;
  let result;
  try {
    result = await uatRequest('/planner?' + plannerWindowQuery(tab, range));
  } catch (error) {
    if (!current()) return false;
    throw error;
  }
  // A manual reload has the same stale-response risks as an automatic refresh.
  if (!current()) return false;
  return applyPlannerWindow(result, tab, range);
}

function applyPlannerWindow(result, tab, range) {
  const object = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
  const strings = value => Array.isArray(value) && value.every(item => typeof item === 'string');
  const rows = value => Array.isArray(value) && value.every(object);
  const directory = result?.directory;
  const optionalArrays = { t: ['tags', 'ded', 'chs', 'd', 'md', 'dt'], o: ['ed', 'ch'], w: ['a'] };
  if (!Number.isInteger(result?.version) || result.version < 0 ||
      !object(result.state) || !object(result.state.cfg) ||
      !['t', 'o', 'w', 'ch', 'pp', 'st'].every(key => rows(result.state[key])) ||
      !Object.entries(optionalArrays).every(([key, fields]) => result.state[key].every(row =>
        fields.every(field => row[field] == null || Array.isArray(row[field])))) ||
      !strings(result.export_tables) || !strings(result.planner_tabs) || !object(directory) ||
      !rows(directory.people) || !directory.people.every(person => typeof person.id === 'string') ||
      !strings(directory.assignable_ids) || (directory.groups != null && !rows(directory.groups))) {
    throw new Error('ข้อมูลแพลนที่ได้รับไม่ครบ กรุณาลองโหลดอีกครั้ง');
  }
  if (Number.isInteger(planVersion) && result.version < planVersion) return false;
  const fingerprint = JSON.stringify(result);
  const nextState = structuredClone(result.state);
  norm(nextState);
  const baseline = structuredClone(nextState);
  // Validate and normalize before committing a replacement, including confirmed discards.
  plannerResponseFingerprint = fingerprint;
  view = tab;
  loadedPlannerRange = range;
  plannerExportTablesAllowed = result.export_tables;
  applyPlannerTabs(result.planner_tabs);
  S = nextState;
  norm();
  plannerBaseline = baseline;
  plannerStatusChanges = [];
  applyPlannerVersion(result);
  const canEditSettings = ROLE === 'admin' && ['l', 'c', 'e', 'ec'].includes(view);
  $('stbtn').hidden = !canEditSettings;
  $('channel-menu').hidden = !canEditSettings;
  $('exportTables').hidden = !plannerExportTablesAllowed.length;
  return true;
}

async function changePlannerWindow(next, range, render = rv) {
  if (plannerLoading || saveInProgress || savePending) {
    if (savePending || saveInProgress) alert('กรุณารอบันทึกงานให้เสร็จก่อนเปลี่ยนช่วงวันที่หรือแท็บ');
    return false;
  }
  plannerLoading = true;
  const header = document.querySelector('header');
  const workspace = $('workspace');
  header.inert = true;
  workspace.inert = true;
  showPlannerStatus('กำลังโหลดแพลน…', '');
  try {
    if (!await readPlannerWindow(next, range)) return false;
    SEL = [];
    ASG = false;
    render();
    showPlannerStatus('พร้อมใช้งาน', '');
    return true;
  } catch (error) {
    if (error.status === 401) location.replace('/');
    if (error.code === 'planner_tab_forbidden') {
      allowedPlannerTabs.delete(next);
      applyPlannerTabs([...allowedPlannerTabs]);
    }
    showPlannerStatus('เปิดแท็บไม่ได้', error.message, true);
    return false;
  } finally {
    plannerLoading = false;
    header.inert = false;
    workspace.inert = false;
  }
}

function setView(next) {
  if (!ready || next === view || !allowedPlannerTabs.has(next)) return;
  return changePlannerWindow(next, selectedPlannerRange(next), mode);
}

async function changePlannerDates(update) {
  if (!ready || plannerLoading || saveInProgress || savePending) return false;
  const previous = { mo: new Date(mo), KM: KMODE, KD, TMD, TMM };
  update();
  if (await changePlannerWindow(view, selectedPlannerRange())) return true;
  ({ mo, KM: KMODE, KD, TMD, TMM } = previous);
  return false;
}

function preparePlannerSchedule(from, to) {
  if (loadedPlannerRange?.[0] <= from && loadedPlannerRange?.[1] >= to) return true;
  return changePlannerWindow(view, [from, to]);
}

async function preparePlannerMove(from, to) {
  if (loadedPlannerRange?.[0] <= to && loadedPlannerRange?.[1] >= to) return true;
  const [start, end] = loadedPlannerRange;
  return changePlannerWindow(view, [
    [from, to, start].sort()[0], [from, to, end].sort().at(-1),
  ]);
}

async function load({ discardPending = false } = {}) {
  if (plannerLoading || saveInProgress) return false;
  plannerLoading = true;
  const header = document.querySelector('header');
  const workspace = $('workspace');
  header.inert = true;
  workspace.inert = true;
  try {
    const profile = await uatRequest('/me');
    ROLE = profile.planner_role;
    PERSON = profile.planner_person_id;
    canManageAccounts = ['admin', 'co_admin'].includes(profile.system_role);
    applyPlannerTabs(profile.planner_tabs);
    const templateEntry = $('wft-planner-entry');
    if (templateEntry) templateEntry.hidden = !(canManageAccounts && allowedPlannerTabs.has('w'));
    if (!allowedPlannerTabs.size) throw Object.assign(new Error('บัญชีนี้ไม่มีสิทธิ์เปิดแพลนลงคลิป'), { status: 403 });
    const requestedTab = !ready ? new URLSearchParams(location.search).get('tab') : view;
    const deniedTab = requestedTab && !allowedPlannerTabs.has(requestedTab);
    if (requestedTab && !deniedTab) view = requestedTab;
    else if (!allowedPlannerTabs.has(view)) view = allowedPlannerTabs.values().next().value;
    if (!await readPlannerWindow(view, selectedPlannerRange(view), { discardPending })) return false;
    savePending = false;
    planError = null;
    plannerSaveUnconfirmed = false;
    ready = true;
    $('workspace').dataset.role = ROLE;
    $('workspace').hidden = false;
    if (ROLE !== 'admin' && PERSON) TMS = [PERSON];
    applyRole();
    $('plannerLogout').hidden = false;
    mode();
    showPlannerStatus('พร้อมใช้งาน', deniedTab ? 'บัญชีนี้ไม่มีสิทธิ์เข้าแท็บที่เลือก' : '');
    startPlannerAutoRefresh();
  } catch (error) {
    if (error.status === 401 && !savePending && !saveInProgress) {
      location.replace('/');
      return;
    }
    if (error.status === 403) {
      ready = false;
      $('workspace').hidden = true;
      $('plannerLogout').hidden = false;
      for (const control of ['stbtn','channel-menu','exportTables','recoverClip']) $(control).hidden = true;
    }
    showPlannerStatus('เปิดแพลนไม่ได้', error.message, true);
  } finally {
    plannerLoading = false;
    header.inert = false;
    workspace.inert = false;
  }
}

async function logoutPlanner() {
  if (saveInProgress) return alert('รอให้บันทึกหรือกู้คืนข้อมูลเสร็จก่อนออกจากระบบ');
  if (savePending && !confirm('ออกจากระบบโดยละทิ้งการแก้ไขที่ยังไม่ได้บันทึกหรือไม่?')) return;

  const header = $('plannerLogout').closest('header');
  const workspace = $('workspace');
  plannerReadGeneration++;
  header.inert = true;
  workspace.inert = true;
  try {
    await uatRequest('/logout', 'POST');
    location.replace('/');
  } catch (error) {
    showPlannerStatus('ออกจากระบบไม่สำเร็จ', error.message);
    header.inert = false;
    workspace.inert = false;
    $('plannerLogout').focus();
  }
}

window.addEventListener('pageshow', event => {
  if (!event.persisted) return;
  if (savePending || saveInProgress || planError || plannerHasDraft()) {
    plannerAutoRefresh = null;
    startPlannerAutoRefresh();
  } else location.reload();
});

function sv() {
  if (!ready) return Promise.resolve(false);
  plannerReadGeneration++;
  savePending = true;
  return planError ? Promise.resolve(false) : savePlanner();
}

function applySavedTemplateScope(submitted) {
  const completedTab = view === 'd';
  const departed = new Set(submitted.t.filter(clip =>
    ['1', 'true'].includes(String(clip.done)) !== completedTab
  ).map(clip => clip.id));
  if (!departed.size) return;

  // A completed or reopened template has moved outside the loaded tab. Remove
  // its daily rows from both snapshots so the next queued save cannot patch them.
  for (const snapshot of [submitted, S]) {
    snapshot.t = snapshot.t.filter(clip => !departed.has(clip.id));
    snapshot.o = snapshot.o.filter(row => !departed.has(row.tid));
  }
}

function savePlanner() {
  if (saveInProgress) return plannerSavePromise;
  saveInProgress = true;
  plannerSavePromise = (async () => {
  showPlannerStatus('กำลังบันทึก…', '');
  try {
    while (savePending) {
      savePending = false;
      const submitted = structuredClone(S);
      const changes = plannerChanges(plannerBaseline, submitted);
      const statusChanges = plannerStatusChanges.slice();
      if (statusChanges.length) changes.status_changes = statusChanges;
      if (!Object.keys(changes).length) continue;
      const version = planVersion;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 20000);
      let result;
      try {
        result = await uatRequest('/planner', 'PUT', { version, changes, tab: view }, { signal: controller.signal });
      } catch (error) {
        if (controller.signal.aborted) throw new Error('หมดเวลารอคำตอบ ระบบอาจบันทึกงานแล้ว');
        throw error;
      } finally {
        clearTimeout(timeout);
      }
      if (!Number.isInteger(result?.version) || result.version !== version + 1) {
        throw new Error('ยังยืนยันการบันทึกไม่ได้ กรุณาลองอีกครั้งโดยไม่เพิ่มงานซ้ำ');
      }
      applySavedTemplateScope(submitted);
      plannerBaseline = submitted;
      plannerStatusChanges.splice(0, statusChanges.length);
      applyPlannerVersion(result);
      plannerSaveUnconfirmed = false;
    }
    showPlannerStatus('บันทึกแล้ว', '');
    return true;
  } catch (error) {
    savePending = true;
    planError = error;
    // PUT may be replayed by a browser/proxy after an accepted response is lost.
    if (error.status == null || error.status >= 500 || error.status === 409) plannerSaveUnconfirmed = true;
    const retry = ![400, 403, 409].includes(error.status);
    const message = error.message + (plannerSaveUnconfirmed
      ? ' คำขอก่อนหน้าอาจบันทึกแล้ว โปรดตรวจแพลนล่าสุดด้วยชื่องานและวันที่ก่อนเพิ่มงานซ้ำ' : '');
    showPlannerStatus(plannerSaveFailureLabel(error), message, !retry, retry);
    if (error.status === 401) appendPlannerSignIn($('msg'));
    return false;
  } finally {
    saveInProgress = false;
  }
  })();
  return plannerSavePromise;
}

function plannerSaveFailureLabel(error = planError) {
  const state = plannerSaveUnconfirmed ? 'ยังยืนยันการบันทึกไม่ได้' : 'ยังไม่ได้บันทึก';
  return (error?.status === 409 ? 'ข้อมูลขัดแย้ง · ' : error?.status === 401 ? 'หมดเวลาเข้าสู่ระบบ · ' : '') + state;
}

function appendPlannerSignIn(box) {
  const link = document.createElement('a');
  link.href = '/'; link.target = '_blank'; link.rel = 'noopener';
  link.textContent = ' เข้าสู่ระบบในแท็บใหม่ แล้วกลับมาลองบันทึกอีกครั้ง';
  box.append(link);
}

async function recoverLastClip() {
  const button = $('recoverClip');
  if (button.hidden || ROLE !== 'admin') return;
  if (saveInProgress || savePending) {
    alert('รอให้บันทึกข้อมูลเสร็จก่อนกู้คืนคลิป');
    return;
  }

  saveInProgress = true;
  const header = button.closest('header');
  const workspace = $('workspace');
  header.inert = true;
  workspace.inert = true;
  showPlannerStatus('กำลังกู้คืน…', '');
  try {
    await uatRequest('/planner/restore', 'POST', { version: planVersion, tab: view });
    if (!await readPlannerWindow(view, undefined, { allowWhileSaving: true })) return;
    mode();
    showPlannerStatus('กู้คืนแล้ว', 'กู้คืนประเภทคลิปและข้อมูลรายวันแล้ว');
  } catch (error) {
    showPlannerStatus('กู้คืนไม่สำเร็จ', error.message, [400, 404, 409].includes(error.status));
  } finally {
    header.inert = false;
    workspace.inert = false;
    saveInProgress = false;
  }
}

function resumeSave() {
  planError = null;
  return savePlanner();
}

function verifySync() {
  if (saveInProgress) return alert('รอให้บันทึกข้อมูลเสร็จก่อน');
  if (savePending && !confirm('โหลดแพลนจากฐานข้อมูลและละทิ้งการแก้ไขในหน้านี้ที่ยังไม่ได้บันทึกหรือไม่?')) return;
  return load({ discardPending: savePending });
}

function openAssignedClip(template, date, sequence) {
  const occurrence = S.o.find(row => row.tid === template.id && row.k === date && row.n === sequence) || {};
  const current = occurrence.st || template.st;
  const canEdit = edEff(occurrence, template).includes(PERSON) && !isAdm(current);
  const details = '<h3>' + esc(template.n) + '</h3><p>' + esc(thD(date)) + '</p>';
  if (!canEdit) {
    mod(details + '<p>' + esc(current) + '</p><p>' + esc(occurrence.note || template.note || '') + '</p><button onclick="closeM()">ปิด</button>');
    return;
  }
  mod(details + '<label>สถานะ</label><select id="team-status">' + stOptions(current, current) +
    '</select><label>หมายเหตุ</label><textarea id="team-note">' + esc(occurrence.note || '') +
    '</textarea><div class="row end"><button onclick="closeM()">ยกเลิก</button><button id="team-save" class="pri">บันทึก</button></div>');
  $('team-save').addEventListener('click', () => {
    const next = $('team-status').value;
    if (!canSt(next, current)) return noSt(next);
    setRow(template.id, date, sequence, { st: next, note: $('team-note').value.trim() });
    sv();
    closeM();
    rv();
  });
}

window.addEventListener('beforeunload', (event) => {
  if (!savePending && !saveInProgress) return;
  event.preventDefault();
  event.returnValue = '';
});

