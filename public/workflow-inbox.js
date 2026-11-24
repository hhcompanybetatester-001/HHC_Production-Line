(() => {
  if (document.documentElement.dataset.appEnv === 'PROD') return;
  const panel = document.getElementById('workflow-inbox');
  if (!panel) return;
  const items = document.getElementById('workflow-inbox-items');
  const status = document.getElementById('workflow-inbox-status');
  const pager = document.getElementById('workflow-inbox-pages');
  const previous = document.getElementById('workflow-inbox-previous');
  const next = document.getElementById('workflow-inbox-next');
  const page = document.getElementById('workflow-inbox-page');
  const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[char]);
  const types = { work: 'ส่งงาน', review: 'ตรวจงาน', extension: 'พิจารณาขอเลื่อนส่ง' };
  const format = new Intl.DateTimeFormat('th-TH', { dateStyle: 'medium', timeZone: 'Asia/Bangkok' });
  const date = day => /^\d{4}-\d{2}-\d{2}$/.test(day ?? '') ? format.format(new Date(day + 'T00:00:00+07:00')) : '';
  const project = id => '/workflows.html?project=' + encodeURIComponent(id);
  const listPath = cursor => cursor ? '/workflows?after=' + encodeURIComponent(cursor) + '&limit=50' : '/workflows';
  const validId = value => /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value ?? '');
  let refreshLoop;
  let session = 0;
  let movePage;
  previous?.addEventListener('click', () => movePage?.(false));
  next?.addEventListener('click', () => movePage?.(true));

  window.showWorkflowInbox = async profile => {
    refreshLoop?.stop();
    if (!profile || profile.planner_role === 'none' || profile.planner_tabs && !profile.planner_tabs.includes('w')) {
      panel.hidden = true;
      session++;
      return;
    }
    const current = ++session;
    let busy = false;
    let cursors = [''];
    let nextCursor = '';
    panel.hidden = false;
    if (pager) pager.hidden = true;
    items.innerHTML = '';
    status.textContent = 'กำลังโหลดงานในโครงการ…';
    const visible = () => current === session && !document.hidden && !panel.hidden && panel.getClientRects().length > 0;
    const available = () => visible()
      && !document.activeElement?.closest('#workflow-inbox-items')
      && ![...document.querySelectorAll('#personal-task-form, #task-form')].some(form => !form.hidden)
      && !document.querySelector('#task-detail [aria-busy="true"]')
      && ![...document.querySelectorAll('#task-detail :is(input[type="date"], select)')].some(input =>
        input.dataset?.dirty === 'true' || input === document.activeElement
        || input.tagName === 'INPUT' && input.value !== input.defaultValue);
    const canRefresh = () => !busy && available();
    const showError = () => {
      if (current !== session) return;
      status.textContent = 'โหลดงานในโครงการไม่สำเร็จ ระบบจะลองใหม่อัตโนมัติ';
    };
    async function refresh({ signal, destination } = {}) {
      if (destination ? busy || !visible() : !canRefresh()) return false;
      busy = true;
      try {
        const target = destination ?? cursors;
        const cursor = target.at(-1);
        const { projects, tasks, notifications, next_cursor, has_more, total_projects } =
          await uatRequest(listPath(cursor), 'GET', undefined, { signal });
        if (!(destination ? visible() : available())) return false;
        cursors = target;
        nextCursor = has_more && validId(next_cursor) && next_cursor !== cursor ? next_cursor : '';
        const titles = new Map(projects.map(item => [item.id, item.title]));
        const taskMarkup = tasks.map(task => {
          const pending = task.pending_reviewers?.length;
          const title = task.title || titles.get(task.project_id);
          const href = project(task.project_id) + '#wf-actions';
          return '<li><div class="wf-stage-header"><a href="' + esc(href) + '"><strong>'
            + esc(types[task.kind] || 'เปิดงาน') + ' · ' + esc(title) + '</strong></a>'
            + (date(task.due_on) ? '<span class="muted">ครบกำหนด ' + date(task.due_on) + '</span>' : '')
            + '</div><p class="muted">' + esc(titles.get(task.project_id)) + '</p>'
            + (task.deliverable ? '<p class="wf-text">สิ่งที่ต้องส่ง · ' + esc(task.deliverable) + '</p>' : '')
            + (task.brief ? '<p class="wf-text">' + esc(task.brief) + '</p>' : '')
            + (task.brief_truncated || task.deliverable_truncated ? '<p><a href="' + esc(href)
              + '">อ่านบรีฟและรายละเอียดทั้งหมด</a></p>' : '')
            + (pending ? '<p class="muted">รอผู้ตรวจ ' + pending + ' คน</p>' : '') + '</li>';
        });
        const notices = notifications.map(notice => {
          const message = notice.message
            .replace(/^Review overdue with no available backup: /, 'เกินกำหนดตรวจและไม่มีผู้ตรวจสำรองที่พร้อม · ')
            .replace(/^extension_approved — /, 'อนุมัติคำขอเลื่อนส่ง · ')
            .replace(/^extension_rejected — /, 'ปฏิเสธคำขอเลื่อนส่ง · ');
          return '<li><a href="' + esc(project(notice.project_id))
            + '">' + esc(titles.get(notice.project_id) || 'เปิดโครงการ') + '</a><p class="wf-text">'
            + esc(message) + '</p>' + (notice.message_truncated ? '<p><a href="' + esc(project(notice.project_id) + '#wf-history')
              + '">อ่านรายการเต็มในประวัติโครงการ</a></p>' : '') + '</li>';
        });
        const markup = taskMarkup.length || notices.length ? '<ul>' + [...taskMarkup, ...notices].join('') + '</ul>'
          : '<p class="muted">ไม่มีงานในโครงการที่ต้องทำในหน้านี้</p>';
        if (items.innerHTML !== markup) items.innerHTML = markup;
        if (pager) {
          pager.hidden = cursors.length === 1 && !nextCursor;
          previous.disabled = cursors.length === 1;
          next.disabled = !nextCursor;
          page.textContent = 'หน้าโครงการ ' + cursors.length + ' · สูงสุด 50 โครงการต่อหน้า'
            + (Number.isFinite(total_projects) ? ' · ทั้งหมด ' + total_projects + ' โครงการ' : '');
          if (document.activeElement === previous && previous.disabled) next.focus();
          if (document.activeElement === next && next.disabled) previous.focus();
        }
        status.textContent = '';
      } finally {
        busy = false;
      }
    }
    movePage = async advance => {
      if (advance ? !nextCursor : cursors.length === 1) return;
      const destination = advance ? [...cursors, nextCursor] : cursors.slice(0, -1);
      try { await refresh({ destination }); } catch { showError(); }
    };
    refreshLoop = window.startAutoRefresh({
      refresh, canRefresh, interval: 15000, onError: showError
    });
    try { await refresh(); } catch { showError(); }
  };
})();
