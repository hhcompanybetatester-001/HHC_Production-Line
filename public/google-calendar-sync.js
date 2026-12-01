(() => {
  const panel = document.getElementById('google-sync');
  if (!panel) return;
  const element = id => document.getElementById('google-sync-' + id);
  const status = element('status');
  const lastSync = element('last');
  const connect = element('connect');
  const retry = element('retry');
  const disconnect = element('disconnect');
  const feedback = element('feedback');
  const endpoint = '/calendar/google-sync';
  const labels = {
    unavailable: 'ยังไม่พร้อมให้เชื่อมต่อ',
    disconnected: 'ยังไม่ได้เชื่อมต่อ',
    pending: 'รอส่งงานไป Google Calendar',
    synced: 'ซิงก์แล้ว',
    retrying: 'ส่งงานไม่สำเร็จ ระบบจะลองใหม่',
    reconnect_required: 'กรุณาเชื่อม Google Calendar อีกครั้ง',
    disconnecting: 'กำลังยกเลิกการเชื่อมต่อ',
    cleanup_required: 'กรุณานำปฏิทิน Hamhang ออกจาก Google Calendar ด้วยตนเอง',
    unknown: 'ตรวจสอบสถานะไม่สำเร็จ',
  };
  const format = new Intl.DateTimeFormat('th-TH', {
    dateStyle: 'short', timeStyle: 'medium', timeZone: 'Asia/Bangkok',
  });
  let state;
  let busy = false;
  let timer;

  function render(result) {
    const next = Object.hasOwn(labels, result.state) ? result.state : 'unknown';
    state = next;
    const label = labels[next];
    if (status.textContent !== label) status.textContent = label;
    status.dataset.state = next === 'synced' ? 'active' : next;
    connect.hidden = !['disconnected', 'reconnect_required', 'unavailable'].includes(next);
    connect.disabled = next === 'unavailable';
    connect.textContent = next === 'reconnect_required' ? 'เชื่อม Google Calendar อีกครั้ง' : 'เชื่อม Google Calendar';
    retry.hidden = !['synced', 'pending', 'retrying', 'unknown'].includes(next);
    disconnect.hidden = !['synced', 'pending', 'retrying', 'reconnect_required', 'cleanup_required'].includes(next);
    lastSync.hidden = !result.last_sync;
    if (result.last_sync) lastSync.textContent = 'ซิงก์ล่าสุด ' + format.format(new Date(result.last_sync));
  }

  async function refresh() {
    clearTimeout(timer);
    if (busy || document.hidden || panel.closest('[hidden]')) return;
    busy = true;
    try {
      render(await uatRequest(endpoint));
    } catch (error) {
      render({ state: error.status === 503 ? 'unavailable' : 'unknown' });
    } finally {
      busy = false;
      if (state !== 'unavailable') {
        timer = setTimeout(refresh, ['pending', 'disconnecting'].includes(state) ? 3000 : 15000);
      }
    }
  }

  async function act(action, message) {
    if (busy) return;
    clearTimeout(timer);
    busy = true;
    for (const button of [connect, disconnect, retry]) button.disabled = true;
    feedback.textContent = '';
    try {
      const result = await action();
      if (result?.state) render(result);
    } catch {
      feedback.textContent = message;
    } finally {
      busy = false;
      disconnect.disabled = retry.disabled = false;
      connect.disabled = state === 'unavailable';
      await refresh();
    }
  }

  connect.addEventListener('click', () => act(async () => {
    const result = await uatRequest(endpoint, 'POST', {});
    const url = new URL(result.authorization_url);
    if (url.origin !== 'https://accounts.google.com' || url.pathname !== '/o/oauth2/v2/auth') throw new Error();
    location.assign(url.href);
  }, 'เปิดหน้าขออนุญาต Google ไม่สำเร็จ กรุณาลองอีกครั้ง'));

  retry.addEventListener('click', () => {
    if (state === 'unknown') return refresh();
    return act(() => uatRequest(endpoint + '/retry', 'POST', {}), 'ส่งคำขอซิงก์อีกครั้งไม่สำเร็จ');
  });

  disconnect.addEventListener('click', () => {
    const forget = state === 'cleanup_required';
    const prompt = forget
      ? 'ยืนยันยกเลิกการเชื่อมต่อใน Hamhang หลังจากนำปฏิทิน Hamhang ออกจาก Google Calendar แล้ว'
      : 'ยกเลิกการเชื่อมต่อและลบปฏิทิน Hamhang พร้อมกิจกรรมทั้งหมดในปฏิทินนั้นออกจากบัญชี Google ของคุณหรือไม่';
    if (!window.confirm(prompt)) return;
    return act(() => uatRequest(endpoint + (forget ? '?forget=1' : ''), 'DELETE'), 'ยกเลิกการเชื่อมต่อไม่สำเร็จ');
  });

  document.addEventListener('visibilitychange', refresh);
  window.addEventListener('pagehide', () => clearTimeout(timer));
  window.showGoogleCalendarSync = () => {
    panel.hidden = false;
    if (!state) status.textContent = 'กำลังตรวจสอบสถานะ…';
    return refresh();
  };
})();

