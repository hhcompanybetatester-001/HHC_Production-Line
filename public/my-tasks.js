(() => {
  const activeTasks = document.getElementById('task-active');
  const finishedTasks = document.getElementById('task-finished');
  const tomorrowTasks = document.getElementById('tomorrow-tasks');
  const todayDate = document.getElementById('my-task-date');
  const tomorrowDate = document.getElementById('tomorrow-task-date');
  const message = document.getElementById('task-message');
  const finishedMessage = document.getElementById('task-finished-message');
  const pagination = document.getElementById('task-pagination');
  const pageControls = document.getElementById('task-page-controls');
  const pageInfo = document.getElementById('task-page-info');
  const previousPage = document.getElementById('task-page-previous');
  const nextPage = document.getElementById('task-page-next');
  const assignForm = document.getElementById('task-form');
  const openForm = document.getElementById('open-task-form');
  const closeForm = document.getElementById('close-task-form');
  const personalForm = document.getElementById('personal-task-form');
  const openPersonalForm = document.getElementById('open-personal-task-form');
  const closePersonalForm = document.getElementById('close-personal-task-form');
  const tz = 'Asia/Bangkok';
  const dateTime = new Intl.DateTimeFormat('th-TH', {
    timeZone: tz, dateStyle: 'medium', timeStyle: 'short'
  });
  const calendarDate = new Intl.DateTimeFormat('th-TH', { timeZone: tz, dateStyle: 'long' });
  const dayFormat = new Intl.DateTimeFormat('en', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit'
  });
  const sourceLabels = { work: 'วางแผนงาน', clip: 'งานตัดคลิป', general: 'งานทั่วไป', personal: 'งานส่วนตัว' };
  let changing = false;
  let showPlannerLink = false;
  let finishedPage = 1;
  let finishedPageCount = 1;
  let activeSnapshot = null;
  let completedSnapshot = null;
  let taskRefreshGeneration = 0;
  let automaticRefresh;
  let taskHome;
  let viewerName = '';
  const syncStatus = document.getElementById('task-sync-status');

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function bangkokDay(value) {
    const parts = Object.fromEntries(dayFormat.formatToParts(new Date(value)).map(part => [part.type, part.value]));
    return parts.year + '-' + parts.month + '-' + parts.day;
  }

  function updateMessage(text, error = false, target = message) {
    target.textContent = text;
    target.classList.toggle('is-error', error);
  }

  function button(label, type = 'button') {
    const control = element('button', label);
    control.type = type;
    return control;
  }

  function isChecked(task) {
    return task.my_checked ?? task.done;
  }

  const taskLinkDenied = error => [401, 403, 404].includes(error?.status);

  async function resolveTaskLink(search, signal) {
    const params = new URLSearchParams(search);
    const id = params.get('task');
    const view = params.get('view') ?? 'active';
    if (!id || id.length > 256 || params.getAll('task').length !== 1 || params.getAll('view').length > 1 ||
        !['active', 'completed'].includes(view)) return null;
    const { task } = await uatRequest('/tasks/detail?id=' + encodeURIComponent(id), 'GET', undefined, { signal });
    if (task?.id !== id || Boolean(isChecked(task)) !== (view === 'completed')) return null;
    // Like completed history, allow reopening only when the task is still in the actor's current projection.
    const current = view === 'completed' ? { ...task, can_reopen: true, completed_at: task.my_checked_at } : task;
    return { task: current, view };
  }

  function taskCard(task, { compact = false, completed = false } = {}) {
    const checked = completed || isChecked(task);
    const personal = task.source === 'personal';
    const readOnly = completed && task.can_reopen === false;
    const card = element('article', undefined, 'panel task-card' +
      (compact ? ' task-card-compact' : '') + (completed ? ' task-card-history' : ''));
    card.dataset.taskId = task.id;
    const head = element('div', undefined, 'task-card-head');
    const checkLabel = element('label', undefined, 'task-check');
    const check = element('input');
    check.type = 'checkbox';
    check.checked = checked;
    check.dataset.taskCheck = task.id;
    check.setAttribute('aria-label', 'ทำเสร็จแล้ว: ' + task.title);
    if (readOnly) {
      check.disabled = true;
      checkLabel.classList.add('task-check-readonly');
      checkLabel.title = 'งานนี้ไม่สามารถย้ายกลับไปดำเนินการได้';
    } else {
      check.addEventListener('change', () => setTaskChecked(task, check));
    }
    checkLabel.append(check, element('span', 'ฉันทำงานนี้เสร็จแล้ว', 'task-check-caption'));
    const title = element('div', undefined, 'task-title');
    title.append(element('h4', task.title), element('span', sourceLabels[task.source], 'task-source'));
    head.append(checkLabel, title);
    card.append(head);
    if (completed && task.completed_at) {
      const time = element('time', 'เสร็จเมื่อ ' + dateTime.format(new Date(task.completed_at)) + ' น.');
      time.dateTime = task.completed_at;
      card.append(time);
    }
    if (completed && personal && !task.description) return card;

    const dueText = task.due_at ? dateTime.format(new Date(task.due_at)) + ' น.' : 'ยังไม่มีกำหนดส่ง';
    let content = card;
    if (compact && !personal) {
      card.append(element('span', task.due_at ? 'กำหนดส่ง ' + dueText : dueText, 'task-card-due'));
    }
    if (compact || completed) {
      content = element('details');
      content.append(element('summary', checked ? 'รายละเอียด' : 'รายละเอียดและวันทำ'));
      card.append(content);
    }
    if (task.description) content.append(element('p', task.description, 'preserve-text'));

    if (!personal) {
      const details = element('dl', undefined, 'facts task-details');
      details.append(
        element('dt', 'ผู้รับผิดชอบ'), element('dd', viewerName || 'คุณ'),
        element('dt', 'ผู้มอบหมาย'), element('dd', task.assigned_by || 'ไม่มีข้อมูล'),
        element('dt', 'มอบหมายเมื่อ'), element('dd', task.assigned_at ? dateTime.format(new Date(task.assigned_at)) : 'ไม่มีข้อมูล')
      );
      if (!compact) {
        const deadline = element('dd', dueText);
        if (!checked && task.due_at && Date.parse(task.due_at) < Date.now()) deadline.classList.add('task-overdue');
        details.append(element('dt', 'กำหนดส่ง'), deadline);
      }
      content.append(details);
    }
    if (checked) return card;

    const form = element('form', undefined, 'task-plan');
    const label = element('label', 'วันที่ตั้งใจทำ');
    const input = element('input');
    input.type = 'date';
    if (task.due_at) input.max = bangkokDay(task.due_at);
    input.value = task.planned_on || '';
    input.defaultValue = input.value;
    label.append(input);
    const save = button('บันทึกวันทำ', 'submit');
    form.append(label, save);
    form.addEventListener('submit', event => {
      event.preventDefault();
      void setTaskPlan(task, input.value || null, save);
    });
    if (task.planned_on) {
      const clear = button('ล้างวันทำ');
      clear.addEventListener('click', () => setTaskPlan(task, null, clear));
      form.append(clear);
    }
    if (['work', 'clip'].includes(task.source) && showPlannerLink) {
      const planner = element('a', 'เปิดแพลนลงคลิป');
      planner.href = '/planner.html';
      form.append(planner);
    }
    content.append(form);
    return card;
  }

  function taskList(tasks, emptyText, options) {
    if (!tasks.length) return element('p', emptyText, 'panel empty-tasks');
    const list = element('div', undefined, 'task-stack');
    list.append(...tasks.map(task => taskCard(task, options)));
    return list;
  }

  function addGroup(root, label, tasks, { emptyText, collapsible = false, expanded = false, urgent = false } = {}) {
    if (!tasks.length && !emptyText) return;
    const section = element(collapsible ? 'details' : 'section', undefined, 'task-group');
    if (collapsible) section.open = expanded;
    const title = element(collapsible ? 'summary' : 'h3', label + (tasks.length ? ' · ' + tasks.length + ' งาน' : ''));
    if (urgent) title.classList.add('task-overdue');
    section.append(title, taskList(tasks, emptyText));
    root.append(section);
  }

  function renderActiveTasks({ today, tasks }, movedTaskId) {
    const next = new Date(today + 'T00:00:00Z');
    next.setUTCDate(next.getUTCDate() + 1);
    const tomorrow = next.toISOString().slice(0, 10);
    for (const [target, day] of [[todayDate, today], [tomorrowDate, tomorrow]]) {
      target.dateTime = day;
      target.textContent = calendarDate.format(new Date(day + 'T00:00:00+07:00'));
    }
    if (taskHome) {
      taskHome.renderActive({ today, tasks });
      return;
    }
    const overdue = [];
    const current = [];
    const nextDay = [];
    const upcoming = [];
    const deadline = task => task.due_at ? Date.parse(task.due_at) : Number.POSITIVE_INFINITY;
    const ordered = tasks.slice().sort((a, b) => deadline(a) - deadline(b));
    for (const task of ordered) {
      const dueDay = task.due_at ? bangkokDay(task.due_at) : null;
      if (dueDay && dueDay < today) overdue.push(task);
      else if (dueDay === today || task.planned_on === today) current.push(task);
      else if (dueDay === tomorrow || task.planned_on === tomorrow) nextDay.push(task);
      else upcoming.push(task);
    }
    const result = document.createDocumentFragment();
    addGroup(result, 'วันนี้', current, { emptyText: 'ไม่มีงานสำหรับวันนี้' });
    addGroup(result, 'เลยกำหนด', overdue, { urgent: true });
    addGroup(result, 'งานถัดไป', upcoming, {
      collapsible: true,
      expanded: activeTasks.querySelector('details.task-group')?.open || upcoming.some(task => task.id === movedTaskId)
    });
    activeTasks.replaceChildren(result);
    tomorrowTasks.replaceChildren(taskList(nextDay, 'ไม่มีงานสำหรับพรุ่งนี้', { compact: true }));
  }

  function updatePagination() {
    previousPage.disabled = changing || finishedPage <= 1;
    nextPage.disabled = changing || finishedPage >= finishedPageCount;
  }

  async function refreshActiveTasks(movedTaskId) {
    const data = await uatRequest('/tasks?active=1');
    applyActiveTasks(data, movedTaskId);
  }

  function expandedTaskDetails(root) {
    return new Set([...root.querySelectorAll('article[data-task-id] details[open]')]
      .map(details => details.closest('article').dataset.taskId));
  }

  function restoreTaskDetails(root, expanded) {
    root.querySelectorAll('article[data-task-id] details').forEach(details => {
      details.open = expanded.has(details.closest('article').dataset.taskId);
    });
  }

  function applyActiveTasks(data, movedTaskId) {
    const snapshot = JSON.stringify(data);
    if (snapshot === activeSnapshot && !movedTaskId) return;
    const expanded = new Set([...expandedTaskDetails(activeTasks), ...expandedTaskDetails(tomorrowTasks)]);
    renderActiveTasks(data, movedTaskId);
    restoreTaskDetails(activeTasks, expanded);
    restoreTaskDetails(tomorrowTasks, expanded);
    activeSnapshot = snapshot;
  }

  async function refreshCompletedTasks(requestedPage) {
    applyCompletedTasks(await uatRequest('/tasks/completed?page=' + requestedPage));
  }

  function applyCompletedTasks(data) {
    const snapshot = JSON.stringify(data);
    if (snapshot === completedSnapshot) return;
    const { page, page_size, total, tasks } = data;
    const expanded = expandedTaskDetails(finishedTasks);
    finishedPage = page;
    finishedPageCount = Math.max(1, Math.ceil(total / page_size));
    pageInfo.textContent = 'หน้า ' + page + ' / ' + finishedPageCount + ' · ' + total + ' งาน';
    pagination.hidden = !total;
    pageControls.hidden = finishedPageCount <= 1;
    updatePagination();
    if (taskHome) taskHome.renderCompleted(data);
    else finishedTasks.replaceChildren(taskList(tasks, 'ยังไม่มีงานที่เสร็จแล้ว', { completed: true }));
    restoreTaskDetails(finishedTasks, expanded);
    completedSnapshot = snapshot;
  }

  function canRefreshTasks() {
    if (changing || !assignForm.hidden || !personalForm.hidden || document.getElementById('workspace').hidden) return false;
    if (taskHome && !taskHome.canRefresh()) return false;
    for (const root of [activeTasks, tomorrowTasks]) {
      const dates = root.querySelectorAll('.task-plan input[type="date"]');
      if ([...dates].some(input => input.value !== input.defaultValue || input === document.activeElement)) return false;
    }
    return true;
  }

  async function refreshTasksAutomatically({ signal } = {}) {
    if (!canRefreshTasks()) return false;
    const generation = taskRefreshGeneration;
    const requestedPage = finishedPage;
    const linkedId = taskHome?.linkedTaskId();
    const [active, completed, linked] = await Promise.allSettled([
      uatRequest('/tasks?active=1', 'GET', undefined, { signal }),
      uatRequest('/tasks/completed?page=' + requestedPage, 'GET', undefined, { signal }),
      linkedId ? resolveTaskLink(window.location.search, signal) : null
    ]);
    // A user may start editing, save a task, or change page while these reads
    // are in flight. Never apply their older response over the user's action.
    if (generation !== taskRefreshGeneration || requestedPage !== finishedPage || !canRefreshTasks()) return false;
    const failed = [active, completed].find(result => result.status === 'rejected');
    if (signal?.aborted) throw failed?.reason ?? linked.reason ?? signal.reason;
    if (!failed) {
      applyActiveTasks(active.value);
      applyCompletedTasks(completed.value);
    }
    if (linkedId && taskHome.linkedTaskId() === linkedId) {
      if (linked.status === 'fulfilled' || taskLinkDenied(linked.reason)) {
        taskHome.updateLinkedTask(linked.value?.task ?? null, linkedId);
      } else if (!failed) {
        throw linked.reason;
      }
    }
    if (failed) throw failed.reason;
    await taskHome?.refreshContext({ signal });
    if (syncStatus) {
      syncStatus.textContent = 'อัปเดตอัตโนมัติ · ตรวจล่าสุด ' + dateTime.format(new Date()) + ' น.';
      syncStatus.classList.toggle('is-error', false);
    }
    return true;
  }

  async function refreshAfterCheck(checked, taskId) {
    const results = await Promise.allSettled([
      refreshActiveTasks(taskId), refreshCompletedTasks(checked ? 1 : finishedPage)
    ]);
    const failed = results.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
  }

  async function changeTask(control, action, success, update = () => refreshActiveTasks(), feedback = message) {
    if (changing || taskHome?.isBusy()) return false;
    if (taskHome?.hasStatusDraft()) {
      taskHome.notify('กรุณาบันทึกหรือคืนค่าสถานะคลิปก่อนบันทึกการเปลี่ยนแปลงงาน');
      return false;
    }
    changing = true;
    taskHome?.setBusy(true);
    taskRefreshGeneration++;
    control.disabled = true;
    updatePagination();
    updateMessage('', false, feedback);
    let saved = false;
    try {
      const result = await action();
      saved = true;
      await update(result);
      updateMessage(success, false, feedback);
    } catch (error) {
      updateMessage(saved ? success + ' แต่โหลดรายการล่าสุดไม่ได้' : error.message, true, feedback);
    } finally {
      changing = false;
      taskHome?.setBusy(false);
      control.disabled = false;
      updatePagination();
    }
    return saved;
  }

  async function setTaskChecked(task, control) {
    const checked = control.checked;
    if (taskHome?.hasDateDraft()) {
      control.checked = !checked;
      taskHome.notify('กรุณาบันทึกหรือคืนค่าวันที่ตั้งใจทำก่อนเปลี่ยนการทำเสร็จ');
      return;
    }
    const moveFocus = document.activeElement === control;
    const saved = await changeTask(
      control, () => uatRequest('/tasks/check', 'POST', { id: task.id, checked }),
      checked ? 'บันทึกว่างานเสร็จแล้ว' : 'ย้ายงานกลับไปดำเนินการแล้ว',
      () => refreshAfterCheck(checked, task.id), checked ? message : finishedMessage
    );
    if (!saved) control.checked = !checked;
    if (moveFocus && (document.activeElement === document.body || document.activeElement === control)) {
      document.querySelector(`[data-task-check="${CSS.escape(task.id)}"]`)?.focus();
    }
  }

  function setTaskPlan(task, planned_on, control) {
    return changeTask(control, () => uatRequest('/tasks/plan', 'PUT', { id: task.id, planned_on }),
      planned_on ? 'บันทึกวันที่ตั้งใจทำแล้ว' : 'ล้างวันที่ตั้งใจทำแล้ว', () => refreshActiveTasks(task.id));
  }

  async function turnPage(offset, control) {
    const page = finishedPage + offset;
    if (changing || page < 1 || page > finishedPageCount) return;
    const moveFocus = document.activeElement === control;
    changing = true;
    taskRefreshGeneration++;
    updatePagination();
    updateMessage('', false, finishedMessage);
    try {
      await refreshCompletedTasks(page);
    } catch (error) {
      updateMessage(error.message, true, finishedMessage);
    } finally {
      changing = false;
      updatePagination();
      if (moveFocus && document.activeElement === document.body) {
        const target = control.disabled ? (offset === 1 ? previousPage : nextPage) : control;
        target.focus();
      }
    }
  }

  previousPage.addEventListener('click', () => turnPage(-1, previousPage));
  nextPage.addEventListener('click', () => turnPage(1, nextPage));

  function toggleAssignForm(open, focusTrigger = true) {
    assignForm.hidden = !open;
    openForm.setAttribute('aria-expanded', String(open));
    if (open) assignForm.elements.title.focus();
    else if (focusTrigger && !openForm.hidden) openForm.focus();
  }

  function togglePersonalForm(open, focusTrigger = true) {
    personalForm.hidden = !open;
    openPersonalForm.setAttribute('aria-expanded', String(open));
    if (open) {
      personalForm.elements.planned_on.value = todayDate.dateTime || bangkokDay(Date.now());
      personalForm.elements.title.focus();
    } else {
      personalForm.reset();
      if (focusTrigger) openPersonalForm.focus();
    }
  }

  openPersonalForm.addEventListener('click', () => {
    if (changing) return;
    updateMessage('');
    if (!personalForm.hidden) return togglePersonalForm(false);
    if (!assignForm.hidden) toggleAssignForm(false, false);
    togglePersonalForm(true);
  });

  closePersonalForm.addEventListener('click', () => {
    if (changing) return;
    updateMessage('');
    togglePersonalForm(false);
  });

  personalForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (changing) return;
    const data = Object.fromEntries(new FormData(personalForm));
    data.title = data.title.trim();
    if (!data.title) {
      updateMessage('กรุณาระบุชื่องาน', true);
      personalForm.elements.title.focus();
      return;
    }
    data.planned_on ||= null;
    const control = event.submitter || personalForm.querySelector('[type="submit"]');
    const created = await changeTask(control, () => uatRequest('/tasks/personal', 'POST', data),
      'เพิ่มงานส่วนตัวแล้ว', result => refreshActiveTasks(result.id));
    if (created) togglePersonalForm(false);
  });

  openForm.addEventListener('click', async () => {
    if (changing) return;
    if (!assignForm.hidden) return toggleAssignForm(false);
    if (!personalForm.hidden) togglePersonalForm(false, false);
    updateMessage('');
    openForm.disabled = true;
    try {
      const assignees = await uatRequest('/tasks/assignees');
      if (!personalForm.hidden || changing) return;
      const options = assignees.map(user => new Option(user.full_name + ' (' + user.username + ')', user.user_id));
      if (!options.length) {
        updateMessage('ยังไม่มีบัญชีที่รับมอบหมายงานได้', true);
        return;
      }
      assignForm.elements.assignee_id.replaceChildren(new Option('เลือกผู้รับมอบหมาย', ''), ...options);
      toggleAssignForm(true);
    } catch (error) {
      updateMessage(error.message, true);
    } finally {
      openForm.disabled = false;
    }
  });

  closeForm.addEventListener('click', () => toggleAssignForm(false));
  assignForm.addEventListener('submit', async event => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(assignForm));
    data.due_at = new Date(data.due_at + '+07:00').toISOString();
    const control = event.submitter || assignForm.querySelector('[type="submit"]');
    const created = await changeTask(control, () => uatRequest('/tasks', 'POST', data), 'มอบหมายงานแล้ว');
    if (created) {
      assignForm.reset();
      toggleAssignForm(false);
    }
  });

  taskHome = window.createTaskHome?.({ card: taskCard, element,
    refresh: () => refreshAfterCheck(false, 'status-updated'), isChanging: () => changing });

  window.showMyTasks = profile => {
    automaticRefresh?.stop();
    const generation = ++taskRefreshGeneration;
    activeSnapshot = completedSnapshot = null;
    viewerName = profile.full_name || profile.username;
    taskHome?.reset();
    showPlannerLink = profile.planner_role !== 'none' && profile.planner_tabs?.length !== 0;
    openForm.hidden = !(profile.can_assign_tasks || ['admin', 'co_admin'].includes(profile.system_role));
    openForm.disabled = openPersonalForm.disabled = true;
    changing = true;
    updateMessage('กำลังโหลดงาน…');
    updateMessage('กำลังโหลดรายการงานที่เสร็จแล้ว…', false, finishedMessage);
    Promise.all([
      refreshActiveTasks().then(() => updateMessage('')).catch(error => updateMessage(error.message, true)),
      refreshCompletedTasks(1).then(() => updateMessage('', false, finishedMessage))
        .catch(error => updateMessage(error.message, true, finishedMessage))
    ]).then(async () => {
      const search = window.location?.search;
      if (!search || !new URLSearchParams(search).has('task') || generation !== taskRefreshGeneration) return;
      try {
        const linked = await resolveTaskLink(search);
        if (generation !== taskRefreshGeneration) return;
        if (linked) taskHome?.openLinkedTask(linked.task, linked.view);
        else taskHome?.showUnavailableLink();
      } catch (error) {
        if (generation !== taskRefreshGeneration) return;
        if (taskLinkDenied(error)) taskHome?.showUnavailableLink();
        else updateMessage('เปิดงานไม่ได้ชั่วคราว กรุณาโหลดหน้าอีกครั้ง', true);
      }
    }).finally(() => {
      if (generation !== taskRefreshGeneration) return;
      changing = false;
      openForm.disabled = openPersonalForm.disabled = false;
      updatePagination();
      automaticRefresh = window.startAutoRefresh({
        areas: ['tasks'],
        refresh: refreshTasksAutomatically,
        canRefresh: canRefreshTasks,
        onError(error) {
          if (error.status === 401) {
            automaticRefresh?.stop();
            return;
          }
          if (syncStatus) {
            syncStatus.textContent = 'โหลดอัตโนมัติไม่สำเร็จ ระบบจะลองใหม่ · ' + error.message;
            syncStatus.classList.toggle('is-error', true);
          }
        }
      });
    });
  };

  window.addEventListener('uat:sign-in-required', () => {
    taskRefreshGeneration++;
    automaticRefresh?.stop();
  });
})();

