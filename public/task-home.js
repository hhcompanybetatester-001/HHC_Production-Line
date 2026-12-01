(() => {
  const labels = { today: 'วันนี้', tomorrow: 'พรุ่งนี้', all: 'ทั้งหมด', completed: 'เสร็จแล้ว' };
  const sourceLabels = { clip: 'คลิป', work: 'แผนงาน', general: 'งานทั่วไป', personal: 'ส่วนตัว' };
  const dayFormatter = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Bangkok', year: 'numeric', month: '2-digit', day: '2-digit' });
  function day(value) {
    if (!value) return null;
    const parts = Object.fromEntries(dayFormatter.formatToParts(new Date(value)).map(part => [part.type, part.value]));
    return `${parts.year}-${parts.month}-${parts.day}`;
  }
  function group(task, today, tomorrow) {
    const due = day(task.due_at);
    if (due && due < today) return 'overdue';
    if (due === today || task.planned_on === today) return 'today';
    if (due === tomorrow || task.planned_on === tomorrow) return 'tomorrow';
    return 'upcoming';
  }
  window.taskHomeGroup = group;
  window.createTaskHome = ({ card, element, refresh, isChanging }) => {
    const root = document.getElementById('task-workbench');
    if (!root) return null;
    const list = document.getElementById('task-active');
    const history = document.getElementById('task-history');
    const completedList = document.getElementById('task-finished');
    const detail = document.getElementById('task-detail');
    const tabs = document.getElementById('task-filters');
    const summary = document.getElementById('task-list-summary');
    let active = { today: '', tasks: [] }, completed = { tasks: [], total: 0 };
    let filter = 'today', selectedId = null, detailGeneration = 0, saving = false;
    let linkedId = null, linkedTask = null;
    let selectedSnapshot = null, scrollPosition = 0;
    let contextSnapshot = null, contextTarget = null, selectedTask = null;
    let sourceFactsTarget = null, channelsTarget = null;
    let detailBusy = false, heldControls = [];

    function hasDateDraft() {
      return [...detail.querySelectorAll('input[type="date"]')].some(input => input.value !== input.defaultValue);
    }
    function hasStatusDraft() { return detail.querySelector('.task-status-form select')?.dataset.dirty === 'true'; }
    function notify(text) {
      const feedback = document.getElementById('task-detail-feedback');
      if (feedback) feedback.textContent = text;
      document.getElementById('task-message').textContent = text;
    }
    function setBusy(value) {
      if (value === detailBusy) return;
      detailBusy = value;
      if (value) {
        heldControls = [...detail.querySelectorAll('input, select, button')].map(control => [control, control.disabled]);
        heldControls.forEach(([control]) => { control.disabled = true; });
      } else {
        heldControls.forEach(([control, disabled]) => { control.disabled = disabled; });
        heldControls = [];
      }
    }

    function canRefresh() {
      return !saving && !detailBusy && ![...detail.querySelectorAll('input[type="date"], select')]
        .some(input => input.dataset.dirty === 'true' || input.value !== input.defaultValue && input.tagName === 'INPUT' || input === document.activeElement);
    }
    function dates() {
      const next = new Date(active.today + 'T00:00:00Z');
      next.setUTCDate(next.getUTCDate() + 1);
      return [active.today, next.toISOString().slice(0, 10)];
    }
    function rows() {
      const unavailable = linkedTask ? null : linkedId;
      if (filter === 'completed') return completed.tasks.filter(task => task.id !== unavailable);
      const [today, tomorrow] = dates();
      return active.tasks.filter(task => {
        const category = group(task, today, tomorrow);
        return task.id !== unavailable && (filter === 'all' || filter === 'today' && ['overdue', 'today'].includes(category) ||
          filter === 'tomorrow' && category === 'tomorrow');
      }).slice().sort((a, b) => (Date.parse(a.due_at) || Infinity) - (Date.parse(b.due_at) || Infinity));
    }
    function summaryCard(task) {
      const control = element('button', undefined, 'task-choice');
      control.type = 'button';
      control.dataset.taskId = task.id;
      control.setAttribute('aria-pressed', String(task.id === selectedId));
      control.setAttribute('aria-controls', 'task-detail');
      const top = element('span', undefined, 'task-choice-meta');
      top.append(element('span', sourceLabels[task.source] || 'งาน'), element('span', '↗', 'task-choice-arrow'));
      control.append(top, element('strong', task.title));
      if (task.description) control.append(element('span', task.description, 'task-choice-description'));
      const meta = element('span', undefined, 'task-choice-meta');
      const overdue = task.due_at && day(task.due_at) < active.today && filter !== 'completed';
      const dueText = task.due_at ? new Intl.DateTimeFormat('th-TH', { timeZone: 'Asia/Bangkok', day: 'numeric', month: 'short' }).format(new Date(task.due_at)) : 'ยังไม่มีกำหนดส่ง';
      meta.append(element('span', overdue ? 'เลยกำหนด' : filter === 'completed' ? 'ทำเสร็จแล้ว' : task.planned_on ? 'วางแผนแล้ว' : 'รอดำเนินการ', overdue ? 'task-badge overdue' : 'task-badge'), element('span', 'ส่ง ' + dueText));
      control.append(meta);
      const thumbnail = element('span', task.source === 'clip' ? '▶' : task.source === 'personal' ? '✎' : '▤', 'task-choice-thumbnail');
      thumbnail.setAttribute('aria-hidden', 'true');
      control.append(thumbnail);
      control.addEventListener('click', () => {
        if (saving || isChanging()) return;
        if (!canRefresh()) {
          if (selectedId === task.id) { root.classList.add('task-detail-open'); return; }
          notify('มีข้อมูลที่ยังไม่บันทึก กรุณาบันทึกหรือกดคืนค่าก่อนเปลี่ยนงาน');
          return;
        }
        scrollPosition = window.scrollY;
        if (linkedId !== task.id) linkedId = linkedTask = null;
        select(task, true);
        updateSelection();
      });
      return control;
    }
    function updateSelection() {
      root.querySelectorAll('.task-choice').forEach(node => node.setAttribute('aria-pressed', String(node.dataset.taskId === selectedId)));
    }
    function render() {
      if (!active.today) return;
      const tasks = rows();
      if (linkedTask && !tasks.some(task => task.id === linkedTask.id)) tasks.unshift(linkedTask);
      history.hidden = filter !== 'completed';
      list.hidden = filter === 'completed';
      tabs.querySelectorAll('button').forEach(node => {
        const name = node.dataset.filter;
        const [today, tomorrow] = dates();
        const count = name === 'completed' ? completed.total : name === 'all' ? active.tasks.length : active.tasks.filter(task => {
          const category = group(task, today, tomorrow);
          return name === 'today' ? ['overdue', 'today'].includes(category) : category === 'tomorrow';
        }).length;
        node.textContent = `${labels[name]} (${count})`;
        node.setAttribute('aria-pressed', String(name === filter));
      });
      summary.textContent = labels[filter] + ' · ' + (filter === 'completed' ? completed.total : tasks.length) + ' งาน';
      const target = filter === 'completed' ? completedList : list;
      const nodes = [];
      let lastGroup;
      for (const task of tasks) {
        const category = filter === 'completed' ? 'completed' : group(task, ...dates());
        if (category !== lastGroup && filter !== 'completed') {
          nodes.push(element('h3', { overdue: 'เลยกำหนด', today: 'งานวันนี้', tomorrow: 'งานพรุ่งนี้', upcoming: 'งานถัดไป' }[category], 'task-list-group' + (category === 'overdue' ? ' task-overdue' : '')));
          lastGroup = category;
        }
        nodes.push(summaryCard(task));
      }
      if (!tasks.length) nodes.push(element('p', filter === 'today' ? 'ไม่มีงานสำหรับวันนี้ เลือก “ทั้งหมด” เพื่อวางแผนงานถัดไป' : 'ยังไม่มีงานในรายการนี้', 'task-empty'));
      target.replaceChildren(...nodes);
      if (linkedId && !linkedTask) { updateSelection(); return; }
      const selected = tasks.find(task => task.id === selectedId) || tasks[0];
      if (selected) {
        if (JSON.stringify(selected) !== selectedSnapshot || selected.id !== selectedId) select(selected, false);
      } else {
        selectedId = selectedSnapshot = selectedTask = contextTarget = sourceFactsTarget = channelsTarget = null;
        detailGeneration++;
        renderEmpty('งานที่คุณได้รับมอบหมายและงานส่วนตัวจะแสดงในรายการด้านซ้าย');
        root.classList.remove('task-detail-open');
      }
      updateSelection();
    }
    async function loadContext(task, target, generation, { quiet = false, signal } = {}) {
      if (task.source !== 'clip' || filter === 'completed') return;
      if (!quiet) target.textContent = 'กำลังโหลดข้อมูลคลิป…';
      try {
        const context = await uatRequest('/tasks/detail?id=' + encodeURIComponent(task.id), 'GET', undefined, { signal });
        if (generation !== detailGeneration || selectedId !== task.id || saving ||
            target.querySelector('select')?.dataset.dirty === 'true' || target.contains(document.activeElement)) return;
        const snapshot = JSON.stringify(context);
        if (quiet && snapshot === contextSnapshot) return;
        contextSnapshot = snapshot;
        target.replaceChildren();
        if (!context.status) {
          target.append(element('p', 'ไม่มีสิทธิ์ดูรายละเอียดจากแพลนลงคลิป', 'muted'));
          return;
        }
        target.append(element('h3', 'สถานะคลิป'), element('p', context.status, 'task-status-current'));
        const statuses = [...new Set([...(context.statuses || []), context.status])];
        if (statuses.length > 1) {
          const track = element('ul', undefined, 'task-status-track');
          track.setAttribute('aria-label', 'สถานะปัจจุบันและสถานะที่เปลี่ยนได้');
          for (const name of statuses) {
            const step = element('li');
            if (name === context.status) step.setAttribute('aria-current', 'step');
            const dot = element('span', name === context.status ? '▶' : '○', 'task-status-dot');
            dot.setAttribute('aria-hidden', 'true');
            step.append(dot, element('span', name));
            track.append(step);
          }
          target.append(track);
        }
        channelsTarget.replaceChildren(element('span', 'ช่องทางลงงาน', 'muted'));
        for (const name of context.channels || []) channelsTarget.append(element('span', name, 'task-channel'));
        channelsTarget.hidden = !context.channels?.length;
        const assignee = detail.querySelector('.task-details dd');
        if (assignee && context.assignees?.length) assignee.textContent = context.assignees.join(', ');
        const facts = element('dl', undefined, 'task-context-facts');
        const dateText = value => value ? new Intl.DateTimeFormat('th-TH', { dateStyle: 'medium' }).format(new Date(value + 'T12:00:00+07:00')) : 'ไม่ระบุ';
        for (const [label, value] of [['เวลาตัดโดยประมาณ', context.hours == null ? 'ไม่ระบุ' : context.hours + ' ชั่วโมง'], ['วันลงคลิป', dateText(context.posting_on)], ['ช่วงตัดคลิป', dateText(context.edit_start) + (context.edit_end ? ' – ' + dateText(context.edit_end) : '')]]) {
          facts.append(element('dt', label), element('dd', value));
        }
        sourceFactsTarget.replaceChildren(facts);
        if (!context.statuses?.length) {
          target.append(element('p', 'สถานะนี้แก้ไขได้ตามสิทธิ์ในแพลนลงคลิป', 'muted'));
          return;
        }
        const form = element('form', undefined, 'task-status-form');
        const label = element('label', 'เปลี่ยนสถานะคลิป');
        const select = element('select');
        for (const name of new Set([context.status, ...context.statuses])) {
          const option = element('option', name); option.value = name; select.append(option);
        }
        select.value = context.status;
        select.addEventListener('change', () => { select.dataset.dirty = String(select.value !== context.status); });
        label.append(select);
        const save = element('button', 'บันทึกสถานะ', 'primary'); save.type = 'submit';
        const reset = element('button', 'คืนค่า'); reset.type = 'button';
        reset.addEventListener('click', () => { select.value = context.status; select.dataset.dirty = 'false'; notify(''); });
        const feedback = element('p', '', 'feedback'); feedback.setAttribute('role', 'status');
        form.append(label, save, reset, feedback);
        form.addEventListener('submit', async event => {
          event.preventDefault();
          if (saving || isChanging()) return;
          if (hasDateDraft()) { notify('กรุณาบันทึกหรือคืนค่าวันที่ตั้งใจทำก่อนบันทึกสถานะคลิป'); return; }
          saving = true; setBusy(true);
          let committed = false;
          try {
            await uatRequest('/tasks/status', 'PUT', { id: task.id, status: select.value, version: context.version });
            committed = true;
            notify('');
            select.dataset.dirty = 'false';
            // Allow the committed response to replace this detail, with fresh version data.
            selectedSnapshot = null;
            saving = false; setBusy(false);
            await refresh();
          } catch (error) {
            feedback.textContent = committed ? 'บันทึกแล้ว แต่โหลดข้อมูลล่าสุดไม่ได้ กรุณาโหลดหน้าใหม่' : error.status === 409 ? 'มีผู้อื่นแก้ไขแพลนแล้ว กดโหลดสถานะล่าสุดก่อนบันทึกใหม่' : error.message;
            if (error.status === 409) {
              const reload = element('button', 'โหลดสถานะล่าสุด'); reload.type = 'button';
              reload.addEventListener('click', () => { select.dataset.dirty = 'false'; void loadContext(task, target, generation); });
              feedback.append(reload);
            }
          } finally { saving = false; setBusy(false); }
        });
        target.append(form);
      } catch (error) {
        if (generation !== detailGeneration || signal?.aborted) return;
        if (quiet && contextSnapshot) return;
        target.textContent = 'โหลดข้อมูลคลิปไม่ได้: ' + error.message;
        const retry = element('button', 'ลองอีกครั้ง'); retry.type = 'button';
        retry.addEventListener('click', () => void loadContext(task, target, generation));
        target.append(retry);
      }
    }
    function renderEmpty(message) {
      const main = element('div', undefined, 'task-detail-main task-detail-empty');
      main.append(element('div', undefined, 'task-empty-art'), element('h2', 'เลือกงานเพื่อดูรายละเอียด'), element('p', message, 'muted'));
      const side = element('aside', undefined, 'task-detail-side');
      const status = element('section', undefined, 'task-context');
      status.append(element('h3', 'สถานะงาน'), element('p', 'เลือกงานจากรายการเพื่อดูสถานะและการทำเสร็จของคุณ', 'muted'));
      side.append(status);
      detail.replaceChildren(main, side);
    }
    function select(task, userInitiated) {
      selectedId = task.id; selectedSnapshot = JSON.stringify(task);
      selectedTask = task; contextSnapshot = null;
      const generation = ++detailGeneration;
      const back = element('button', '← กลับไปรายการงาน', 'task-detail-back'); back.type = 'button';
      back.addEventListener('click', () => {
        root.classList.remove('task-detail-open');
        window.scrollTo({ top: scrollPosition });
        root.querySelector(`.task-choice[data-task-id="${CSS.escape(task.id)}"]`)?.focus({ preventScroll: true });
      });
      const eyebrow = element('p', sourceLabels[task.source] + ' / รายละเอียดงาน', 'task-detail-eyebrow');
      const reference = element('span', '#' + task.id, 'task-reference'); reference.title = task.id;
      const heading = element('div', undefined, 'task-detail-heading'); heading.append(eyebrow, reference);
      const content = card(task, { completed: filter === 'completed' });
      const completedDetails = content.querySelector('details');
      if (completedDetails) {
        completedDetails.querySelector('summary')?.remove();
        completedDetails.replaceWith(...completedDetails.childNodes);
      }
      const description = content.querySelector('.preserve-text');
      if (description) {
        const block = element('section', undefined, 'task-description-block');
        description.replaceWith(block);
        block.append(element('h3', 'รายละเอียดงาน'), description);
      }
      channelsTarget = element('div', undefined, 'task-channels'); channelsTarget.hidden = true;
      content.querySelector('.task-card-head')?.after(channelsTarget);
      const information = element('section', undefined, 'task-information');
      information.append(element('h3', 'ข้อมูลการทำงาน'));
      const facts = content.querySelector('.task-details');
      if (facts) information.append(facts);
      sourceFactsTarget = element('div', undefined, 'task-source-facts');
      information.append(sourceFactsTarget);
      const plan = content.querySelector('.task-plan');
      if (plan) information.append(plan);
      if (facts || plan || task.source === 'clip') content.append(information);
      const context = element('section', undefined, 'task-context');
      context.hidden = task.source !== 'clip' || filter === 'completed';
      contextTarget = context;
      const resources = element('section', undefined, 'task-resources');
      resources.append(element('h3', 'บรีฟ / สคริปต์ / ไฟล์อ้างอิง'), element('p', 'โฟลเดอร์กลางของทีม · Google Drive', 'muted'));
      const drive = element('a', 'เปิดโฟลเดอร์บรีฟ ↗', 'task-drive-link');
      drive.href = '/api/resources/briefs'; drive.target = '_blank'; drive.rel = 'noopener noreferrer';
      resources.append(drive);
      const feedback = element('p', '', 'feedback'); feedback.id = 'task-detail-feedback'; feedback.setAttribute('role', 'status');
      const resetDates = element('button', 'คืนค่าวันที่ยังไม่บันทึก'); resetDates.type = 'button'; resetDates.className = 'task-reset-dates';
      resetDates.addEventListener('click', () => {
        detail.querySelectorAll('input[type="date"]').forEach(input => { input.value = input.defaultValue; });
        notify('');
      });
      const main = element('div', undefined, 'task-detail-main');
      const side = element('aside', undefined, 'task-detail-side');
      side.setAttribute('aria-label', 'สถานะและการทำเสร็จ');
      const personal = element('section', undefined, 'task-personal-status');
      personal.append(element('h3', 'งานของฉัน'));
      const check = content.querySelector('.task-check');
      if (check) personal.append(check);
      personal.append(element('p', task.source === 'clip' ? 'บันทึกการทำเสร็จของคุณ แยกจากสถานะคลิปที่ใช้ร่วมกับทีม' : 'ติ๊กเมื่อคุณทำงานนี้เสร็จแล้ว', 'muted'));
      information.append(resetDates);
      main.append(back, heading, content, resources, feedback);
      side.append(context, personal);
      detail.replaceChildren(main, side);
      resetDates.hidden = !content.querySelector('input[type="date"]');
      if (userInitiated) {
        root.classList.add('task-detail-open');
        detail.setAttribute('tabindex', '-1'); detail.focus({ preventScroll: true });
        if (window.matchMedia('(max-width: 760px)').matches) window.scrollTo({ top: 0 });
      }
      void loadContext(task, context, generation);
    }
    tabs.querySelectorAll('button').forEach(control => control.addEventListener('click', () => {
      if (saving || isChanging()) return;
      if (!canRefresh()) { notify('กรุณาบันทึกหรือคืนค่าข้อมูลก่อนเปลี่ยนรายการ'); return; }
      linkedId = linkedTask = null;
      filter = control.dataset.filter;
      selectedSnapshot = null;
      root.classList.remove('task-detail-open');
      render();
    }));
    window.addEventListener('beforeunload', event => { if (saving || detailBusy || hasDateDraft() || hasStatusDraft()) { event.preventDefault(); event.returnValue = ''; } });
    function showUnavailableLink() {
      linkedTask = null;
      render();
      selectedId = selectedSnapshot = selectedTask = contextTarget = contextSnapshot = sourceFactsTarget = channelsTarget = null;
      detailGeneration++;
      renderEmpty('งานในลิงก์นี้ไม่มีในรายการของบัญชีปัจจุบันแล้ว');
      updateSelection();
      root.classList.add('task-detail-open');
      detail.setAttribute('tabindex', '-1');
      detail.focus();
    }
    return {
      renderActive(data) { active = data; render(); },
      renderCompleted(data) { completed = data; render(); },
      openLinkedTask(task, view) {
        filter = view === 'completed' ? 'completed' : 'all';
        linkedId = task.id;
        linkedTask = task;
        const current = rows().find(item => item.id === task.id);
        select(current ?? linkedTask, true);
        render();
        updateSelection();
      },
      linkedTaskId() { return linkedId; },
      updateLinkedTask(task, expectedId) {
        if (linkedId !== expectedId) return;
        if (!task) {
          if (linkedTask) showUnavailableLink();
          return;
        }
        if (JSON.stringify(task) !== JSON.stringify(linkedTask)) {
          if (!linkedTask) selectedId = task.id;
          linkedTask = task;
          render();
        }
      },
      showUnavailableLink,
      canRefresh,
      hasStatusDraft, hasDateDraft, notify, setBusy,
      isBusy() { return saving || detailBusy; },
      refreshContext(options) { if (selectedTask && contextTarget && canRefresh()) return loadContext(selectedTask, contextTarget, detailGeneration, { quiet: true, ...options }); },
      reset() {
        active = { today: '', tasks: [] }; completed = { tasks: [], total: 0 };
        selectedId = selectedSnapshot = selectedTask = contextTarget = contextSnapshot = sourceFactsTarget = channelsTarget = null;
        setBusy(false); saving = false;
        detailGeneration++; filter = 'today'; linkedId = linkedTask = null;
        list.replaceChildren(); completedList.replaceChildren();
        renderEmpty('กำลังโหลดงานของคุณ…');
        root.classList.remove('task-detail-open');
      }
    };
  };
})();
