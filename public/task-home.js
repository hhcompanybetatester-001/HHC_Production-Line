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
    let selectedSnapshot = null, scrollPosition = 0;
    let contextSnapshot = null, contextTarget = null, selectedTask = null;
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
      if (filter === 'completed') return completed.tasks;
      const [today, tomorrow] = dates();
      return active.tasks.filter(task => {
        const category = group(task, today, tomorrow);
        return filter === 'all' || filter === 'today' && ['overdue', 'today'].includes(category) || filter === 'tomorrow' && category === 'tomorrow';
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
      control.addEventListener('click', () => {
        if (saving || isChanging()) return;
        if (!canRefresh()) {
          if (selectedId === task.id) { root.classList.add('task-detail-open'); return; }
          notify('มีข้อมูลที่ยังไม่บันทึก กรุณาบันทึกหรือกดคืนค่าก่อนเปลี่ยนงาน');
          return;
        }
        scrollPosition = window.scrollY;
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
      const selected = tasks.find(task => task.id === selectedId) || tasks[0];
      if (selected) {
        if (JSON.stringify(selected) !== selectedSnapshot || selected.id !== selectedId) select(selected, false);
      } else {
        selectedId = selectedSnapshot = null;
        detailGeneration++;
        detail.replaceChildren(element('div', undefined, 'task-empty-art'), element('h2', 'เลือกงานเพื่อดูรายละเอียด'), element('p', 'งานที่คุณได้รับมอบหมายและงานส่วนตัวจะแสดงในรายการด้านซ้าย', 'muted'));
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
        const facts = element('dl', undefined, 'task-context-facts');
        const dateText = value => value ? new Intl.DateTimeFormat('th-TH', { dateStyle: 'medium' }).format(new Date(value + 'T12:00:00+07:00')) : 'ไม่ระบุ';
        for (const [label, value] of [['ช่องทางลงงาน', context.channels?.join(' · ') || 'ไม่ระบุ'], ['ผู้รับผิดชอบ', context.assignees?.join(', ') || 'ไม่ระบุ'], ['เวลาตัดโดยประมาณ', context.hours === null ? 'ไม่ระบุ' : context.hours + ' ชั่วโมง'], ['วันลงคลิป', dateText(context.posting_on)], ['ช่วงตัดคลิป', dateText(context.edit_start) + (context.edit_end ? ' – ' + dateText(context.edit_end) : '')]]) {
          facts.append(element('dt', label), element('dd', value));
        }
        target.append(facts);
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
        reset.addEventListener('click', () => { select.value = context.status; select.dataset.dirty = 'false'; });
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
        target.append(form, element('p', 'สถานะคลิปใช้ร่วมกับทีม ส่วนช่อง “ฉันทำงานนี้เสร็จแล้ว” ใช้กับรายการส่วนตัวของคุณ', 'task-form-hint muted'));
      } catch (error) {
        if (generation !== detailGeneration || signal?.aborted) return;
        if (quiet && contextSnapshot) return;
        target.textContent = 'โหลดข้อมูลคลิปไม่ได้: ' + error.message;
        const retry = element('button', 'ลองอีกครั้ง'); retry.type = 'button';
        retry.addEventListener('click', () => void loadContext(task, target, generation));
        target.append(retry);
      }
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
      const content = card(task, { completed: filter === 'completed' });
      const context = element('section', undefined, 'task-context');
      contextTarget = context;
      const resources = element('section', undefined, 'task-resources');
      resources.append(element('h3', 'บรีฟ / สคริปต์ / ไฟล์อ้างอิง'), element('p', 'เปิดโฟลเดอร์กลางของทีมบน Google Drive', 'muted'));
      const drive = element('a', 'เปิดโฟลเดอร์บรีฟ ↗', 'task-drive-link');
      drive.href = '/api/resources/briefs'; drive.target = '_blank'; drive.rel = 'noopener noreferrer';
      resources.append(drive);
      const feedback = element('p', '', 'feedback'); feedback.id = 'task-detail-feedback'; feedback.setAttribute('role', 'status');
      const resetDates = element('button', 'คืนค่าวันที่ยังไม่บันทึก'); resetDates.type = 'button'; resetDates.className = 'task-reset-dates';
      resetDates.addEventListener('click', () => {
        detail.querySelectorAll('input[type="date"]').forEach(input => { input.value = input.defaultValue; });
        feedback.textContent = '';
      });
      detail.replaceChildren(back, eyebrow, content, resetDates, context, resources, feedback);
      resetDates.hidden = !content.querySelector('input[type="date"]');
      content.querySelectorAll('details').forEach(node => { node.open = true; });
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
      filter = control.dataset.filter;
      selectedSnapshot = null;
      root.classList.remove('task-detail-open');
      render();
    }));
    window.addEventListener('beforeunload', event => { if (saving || detailBusy || hasDateDraft() || hasStatusDraft()) { event.preventDefault(); event.returnValue = ''; } });
    return {
      renderActive(data) { active = data; render(); },
      renderCompleted(data) { completed = data; render(); },
      canRefresh,
      hasStatusDraft, hasDateDraft, notify, setBusy,
      isBusy() { return saving || detailBusy; },
      refreshContext(options) { if (selectedTask && contextTarget && canRefresh()) return loadContext(selectedTask, contextTarget, detailGeneration, { quiet: true, ...options }); },
      reset() {
        active = { today: '', tasks: [] }; completed = { tasks: [], total: 0 };
        selectedId = selectedSnapshot = selectedTask = contextTarget = contextSnapshot = null;
        setBusy(false); saving = false;
        detailGeneration++; filter = 'today';
        list.replaceChildren(); completedList.replaceChildren();
        detail.replaceChildren(element('p', 'กำลังโหลดงานของคุณ…', 'muted'));
        root.classList.remove('task-detail-open');
      }
    };
  };
})();
