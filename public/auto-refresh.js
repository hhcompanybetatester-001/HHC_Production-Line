(() => {
  // Push carries no task data. All reads still use the caller's permission and
  // draft guards, with periodic reconciliation if a notification is missed.
  window.startAutoRefresh = ({ refresh, canRefresh = () => true, onError = () => {}, interval = 15000, areas = [], scopeId = null }) => {
    let timer;
    let stopped = false;
    let running = false;
    let retryDelay = interval;
    let retryNotBefore = 0;
    let requested = false;
    let controller;
    let socket;
    let socketTimeout;
    let connected = false;
    let reconnectTimer;
    let reconnectDelay = 1000;
    const subscriptions = new Set(areas.filter(area => ['planner', 'tasks', 'review'].includes(area)));
    const reviewScope = typeof scopeId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(scopeId)
      ? scopeId.toLowerCase() : null;
    const available = () => !document.hidden && navigator.onLine !== false;
    const pollInterval = () => connected ? Math.max(interval, 30000) : interval;

    function schedule(delay) {
      clearTimeout(timer);
      if (!stopped && available()) timer = setTimeout(run, Math.max(delay, retryNotBefore - Date.now()));
    }

    async function run() {
      if (stopped || running || !available()) return;
      // A notification received during editing stays pending. This cheap guard
      // check sends no API requests, then resumes promptly when the form closes.
      if (!canRefresh()) { schedule(requested ? 500 : pollInterval()); return; }
      running = true;
      requested = false;
      controller = new AbortController();
      const timeout = setTimeout(() => controller?.abort(), 20000);
      try {
        const applied = await refresh({ signal: controller.signal });
        if (applied === false) requested = true;
        retryDelay = pollInterval();
        retryNotBefore = 0;
      } catch (error) {
        retryDelay = Math.min(Math.max(retryDelay, pollInterval()) * 2, 60000);
        retryNotBefore = Date.now() + retryDelay;
        if (!stopped) onError(error);
      } finally {
        // Promise.all can fail before its other read settles. Cancel any sibling
        // request as well so it cannot survive into the next polling cycle.
        controller?.abort();
        clearTimeout(timeout);
        controller = null;
        running = false;
        schedule(requested ? 500 : retryDelay);
      }
    }

    function request() {
      if (stopped) return;
      requested = true;
      if (!available()) { clearTimeout(timer); return; }
      if (running) return;
      schedule(250);
    }

    function closeSocket() {
      clearTimeout(socketTimeout);
      const prior = socket;
      socket = null;
      connected = false;
      if (prior) {
        prior.onopen = prior.onmessage = prior.onclose = prior.onerror = null;
        try { prior.close(1000, 'Page inactive'); } catch { /* Already closed. */ }
      }
    }

    function reconnect() {
      clearTimeout(reconnectTimer);
      if (stopped || !available() || !subscriptions.size) return;
      reconnectTimer = setTimeout(connect, reconnectDelay);
      reconnectDelay = Math.min(reconnectDelay * 2, 30000);
    }

    function connect() {
      clearTimeout(reconnectTimer);
      if (stopped || !available() || socket || !subscriptions.size || typeof WebSocket !== 'function' ||
          (subscriptions.has('review') && !reviewScope)) return;
      try {
        // The browser supplies the existing HttpOnly cookie. Never put a token
        // or the current page's query parameters into the connection URL.
        const url = new URL('/api/sync', location.origin);
        if (!['https:', 'http:'].includes(url.protocol)) return;
        if (subscriptions.has('review')) {
          url.searchParams.set('area', 'review');
          url.searchParams.set('scope', reviewScope);
        }
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
        const current = new WebSocket(url.href);
        socket = current;
        current.onopen = () => {
          if (stopped || socket !== current || !available()) return;
          clearTimeout(socketTimeout);
          // Establish the hub's automatic ping/pong path before it hibernates.
          try { current.send('ping'); } catch { ended(); return; }
          connected = true;
          reconnectDelay = 1000;
          request();
        };
        current.onmessage = event => {
          if (stopped || socket !== current || !available() || typeof event.data !== 'string' || event.data.length > 1024) return;
          let notice;
          try { notice = JSON.parse(event.data); } catch { return; }
          if (notice?.type === 'invalidate' && Array.isArray(notice.areas) &&
              notice.areas.some(area => area !== 'review' && subscriptions.has(area))) request();
          if (notice?.type === 'invalidate' && notice.area === 'review' && subscriptions.has('review') &&
              notice.scope_id === reviewScope && Number.isSafeInteger(notice.cursor) && notice.cursor >= 0 &&
              Number.isSafeInteger(notice.version) && notice.version >= 0) request();
        };
        const ended = () => {
          if (socket !== current) return;
          closeSocket();
          retryDelay = interval;
          request();
          reconnect();
        };
        current.onclose = current.onerror = ended;
        socketTimeout = setTimeout(ended, 10000);
      } catch {
        reconnect();
      }
    }

    function wake() {
      if (!available()) {
        clearTimeout(reconnectTimer);
        closeSocket();
      } else connect();
      request();
    }

    function stop() {
      stopped = true;
      clearTimeout(timer);
      clearTimeout(reconnectTimer);
      closeSocket();
      controller?.abort();
      document.removeEventListener('visibilitychange', wake);
      for (const event of ['focus', 'online', 'offline']) window.removeEventListener(event, wake);
      window.removeEventListener('pagehide', stop);
    }

    document.addEventListener('visibilitychange', wake);
    for (const event of ['focus', 'online', 'offline']) window.addEventListener(event, wake);
    window.addEventListener('pagehide', stop);
    schedule(interval);
    connect();
    return { request, stop };
  };
})();

