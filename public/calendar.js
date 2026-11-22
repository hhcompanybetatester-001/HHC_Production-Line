(() => {
  const panel = document.getElementById('calendar-subscription');
  if (!panel) return;

  const providers = [
    createCalendarControls('calendar-google', '/calendar/subscription/google', 'Google Calendar'),
    createCalendarControls('calendar', '/calendar/subscription', 'Apple Calendar')
  ];

  window.showCalendar = async function showCalendar() {
    panel.hidden = false;
    await Promise.all(providers.map(provider => provider.refreshStatus()));
  };

  window.addEventListener('pagehide', () => {
    providers.forEach(provider => provider.clearLink());
  });

  function createCalendarControls(prefix, endpoint, appName) {
    const element = suffix => document.getElementById(prefix + '-' + suffix);
    const feedPath = new RegExp('^' + endpoint + '/[a-f0-9]{64}\\.ics$');
    const status = element('status');
    const actions = element('actions');
    const issue = element('issue');
    const revoke = element('revoke');
    const refresh = element('refresh');
    const once = element('once');
    const link = element('url');
    const copy = element('copy');
    const activeNotice = element('active-notice');
    const confirmation = element('confirmation');
    const confirmHint = element('confirm-hint');
    const confirm = element('confirm');
    const cancel = element('cancel');
    const message = element('message');
    const help = element('help');
    const statusLabels = {
      active: 'ลิงก์เปิดใช้งานอยู่',
      inactive: 'ยังไม่มีลิงก์',
      unknown: 'ตรวจสอบสถานะไม่สำเร็จ'
    };
    let active = null;
    let pendingAction = null;
    let busy = false;
    let pageGeneration = 0;

    function notify(text, error = false) {
      message.textContent = text;
      message.classList.toggle('is-error', error);
    }

    function setBusy(value) {
      busy = value;
      for (const button of [issue, revoke, refresh, copy, confirm, cancel]) button.disabled = value;
    }

    function setLink(value) {
      link.value = value;
      once.hidden = !value;
      activeNotice.hidden = active !== true || Boolean(value);
    }

    function render(nextActive, issuedLink = '') {
      active = nextActive;
      const state = active === null ? 'unknown' : active ? 'active' : 'inactive';
      status.dataset.state = state;
      status.textContent = statusLabels[state];
      issue.hidden = active === null;
      issue.textContent = active ? 'สร้างลิงก์ใหม่' : 'สร้างลิงก์';
      revoke.hidden = active !== true;
      refresh.hidden = active !== null;
      setLink(issuedLink);
    }

    async function loadStatus() {
      try {
        const result = await uatRequest(endpoint);
        render(typeof result.active === 'boolean' ? result.active : null);
      } catch {
        render(null);
      }
    }

    async function refreshStatus() {
      if (busy) return;
      setBusy(true);
      await loadStatus();
      setBusy(false);
    }

    function validateLink(value) {
      const url = new URL(value);
      const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
      const secure = url.protocol === 'https:' || (local && url.protocol === 'http:');
      if (!secure || url.origin !== location.origin || url.username || url.password || url.search || url.hash ||
          !feedPath.test(url.pathname)) {
        throw new Error('Invalid subscription URL');
      }
      return url.href;
    }

    function openConfirmation(action) {
      pendingAction = action;
      const replacing = action === 'replace';
      confirmHint.textContent = replacing
        ? 'ลิงก์เดิมของ ' + appName + ' จะใช้ไม่ได้ทันที ใช้ลิงก์ใหม่สมัครรับอีกครั้ง'
        : 'ลิงก์เดิมของ ' + appName + ' จะใช้ไม่ได้ทันที หากยังเห็นรายการเดิม ให้นำปฏิทินนั้นออกจากแอป';
      confirm.textContent = replacing ? 'ยืนยันสร้างลิงก์ใหม่' : 'ยืนยันยกเลิกลิงก์';
      notify('');
      actions.hidden = true;
      confirmation.hidden = false;
      cancel.focus();
    }

    function closeConfirmation() {
      pendingAction = null;
      confirmation.hidden = true;
      actions.hidden = false;
    }

    async function changeSubscription(action) {
      if (busy) return;
      setBusy(true);
      notify('');
      const revoking = action === 'revoke';
      const generation = pageGeneration;
      setLink('');
      try {
        if (revoking) {
          const result = await uatRequest(endpoint, 'DELETE');
          if (result.active !== false) throw new Error('Unexpected subscription status');
          render(false);
          notify('ยกเลิกลิงก์แล้ว หากยังเห็นรายการเดิม ให้นำปฏิทินนั้นออกจากแอป');
        } else {
          const result = await uatRequest(endpoint, 'POST', { replace_existing: action === 'replace' });
          if (result.active !== true) throw new Error('Unexpected subscription status');
          render(true, generation === pageGeneration ? validateLink(result.subscription_url) : '');
          if (link.value) help.open = true;
        }
      } catch {
        await loadStatus();
        const feedback = revoking ? 'ยืนยันการยกเลิกลิงก์ไม่ได้' : 'แสดงลิงก์ใหม่ไม่ได้';
        notify(feedback + ' กรุณาตรวจสอบสถานะแล้วลองอีกครั้ง', true);
      }
      setBusy(false);
      if (link.value) link.focus();
      else (issue.hidden ? refresh : issue).focus();
    }

    issue.addEventListener('click', () => {
      if (busy) return;
      if (active) openConfirmation('replace');
      else void changeSubscription('issue');
    });

    revoke.addEventListener('click', () => {
      if (!busy) openConfirmation('revoke');
    });

    confirm.addEventListener('click', () => {
      if (!pendingAction || busy) return;
      const action = pendingAction;
      closeConfirmation();
      void changeSubscription(action);
    });

    cancel.addEventListener('click', () => {
      const opener = pendingAction === 'revoke' ? revoke : issue;
      closeConfirmation();
      opener.focus();
    });

    refresh.addEventListener('click', async () => {
      notify('');
      await refreshStatus();
      if (!issue.hidden) issue.focus();
    });

    copy.addEventListener('click', async () => {
      if (!link.value || busy) return;
      const currentLink = link.value;
      try {
        await navigator.clipboard.writeText(currentLink);
        if (!busy && link.value === currentLink) notify('คัดลอกลิงก์แล้ว');
      } catch {
        if (busy || link.value !== currentLink) return;
        link.focus();
        link.select();
        notify('คัดลอกอัตโนมัติไม่สำเร็จ กรุณาคัดลอกลิงก์ที่เลือกไว้', true);
      }
    });

    return {
      refreshStatus,
      clearLink() {
        pageGeneration++;
        setLink('');
      }
    };
  }
})();

