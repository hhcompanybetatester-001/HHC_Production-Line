const adminDocument = String.raw`<!doctype html>
<html lang="th">
<head>
  <link rel="icon" type="image/x-icon" sizes="16x16 32x32 48x48" href="/favicon.ico?v=20261123">
  <link rel="icon" type="image/png" sizes="48x48" href="/favicon-48.png?v=20261123">
  <link rel="icon" type="image/png" sizes="192x192" href="/favicon-192.png?v=20261123">
  <link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png?v=20261123">
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title data-prod-text="ควบคุมผู้ใช้ · Hamhang">ควบคุมผู้ใช้ · Hamhang UAT</title>
  <link rel="stylesheet" href="/uat.css">
  <link rel="stylesheet" href="/planner-shell.css">
  <script src="/planner-shell.js"></script>
  <script defer src="/api.js"></script>
  <script defer src="/admin.js"></script>
</head>
<body class="planner-shell">
  <header class="workspace-top">
    <a href="/" class="workspace-brand">Hamhang</a><span class="environment" data-uat-only>UAT</span>
    <div class="session-actions" id="admin-session" hidden>
      <strong id="admin-username"></strong>
      <button id="admin-logout" type="button">ออกจากระบบ</button>
    </div>
  </header>
  <main class="workspace-main">
    <nav class="workspace-nav" aria-label="ระบบงาน">
      <a href="/">ระบบงาน</a>
      <a href="/planner.html" id="admin-planner-link" hidden>แพลนลงคลิป</a>
      <a href="/admin.html" aria-current="page">ควบคุมผู้ใช้</a>
    </nav>
    <div class="page-heading">
      <h1>ควบคุมผู้ใช้</h1>
      <button type="button" id="open-user-form" class="primary" aria-expanded="false" aria-controls="user-form" hidden>สร้างบัญชี</button>
    </div>
    <p class="feedback" id="admin-message" role="status"></p>
    <p class="feedback" id="access-managed-notice" hidden>สิทธิ์การเข้าใช้และบทบาทพนักงานจัดการผ่าน Hamhang Hub Admin Console เท่านั้น</p>
    <form id="user-form" class="panel edit spaced-panel" hidden>
      <div class="field-grid">
        <label>Username<input name="username" required minlength="3" maxlength="50" autocapitalize="none" spellcheck="false" autocomplete="off"></label>
        <label>ชื่อที่แสดง<input name="full_name" required maxlength="100" autocomplete="off"></label>
        <label>แผนก<input name="department" required maxlength="100" autocomplete="off"></label>
      </div>
      <div class="row">
        <button type="submit" class="primary">สร้างบัญชีและรับรหัสเริ่มต้น</button>
        <button type="button" id="close-user-form">ยกเลิก</button>
      </div>
    </form>
    <details class="workspace-panel spaced-panel" id="password-history" hidden>
      <summary><strong>ประวัติการรีเซ็ตรหัสผ่าน</strong></summary>
      <p class="feedback" id="password-history-message" role="status"></p>
      <ul class="history" id="password-history-list"></ul>
      <p><button type="button" id="reload-password-history">โหลดประวัติอีกครั้ง</button></p>
    </details>
    <section class="workspace-panel spaced-panel" id="team-groups" aria-labelledby="team-groups-title" hidden>
      <div class="page-heading">
        <h2 id="team-groups-title">กลุ่มย่อย</h2>
        <button type="button" id="new-team-group" class="primary" aria-controls="team-group-form" disabled>สร้างกลุ่ม</button>
      </div>
      <p id="team-group-message" class="feedback" role="status"></p>
      <div id="team-group-list"></div>
      <form id="team-group-form" class="panel edit" aria-labelledby="team-group-editor-title" hidden>
        <h3 id="team-group-editor-title"></h3>
        <label>ชื่อกลุ่ม<input name="name" required maxlength="80" autocomplete="off"></label>
        <fieldset class="planner-tab-fields">
          <legend>สมาชิกในกลุ่ม</legend>
          <div id="team-group-members" class="planner-tab-options team-group-members"></div>
        </fieldset>
        <div class="row">
          <button type="submit" class="primary">บันทึกกลุ่ม</button>
          <button type="button" id="cancel-team-group">ยกเลิก</button>
          <button type="button" class="danger" id="delete-team-group" hidden>ลบกลุ่ม</button>
        </div>
      </form>
    </section>
    <section class="workspace-panel accounts-panel" id="account-list" aria-label="บัญชีผู้ใช้" hidden>
      <div class="account-filters">
        <div class="filter-field">
          <label for="user-search">ค้นหาบัญชี</label>
          <input type="search" id="user-search" placeholder="ชื่อ Username หรืออีเมล">
        </div>
        <div class="filter-field">
          <label for="user-state-filter">สถานะ</label>
          <select id="user-state-filter">
            <option value="">ทุกสถานะ</option>
            <option value="active">ใช้งาน</option>
            <option value="suspended">ระงับ</option>
            <option value="deleted">ลบแล้ว</option>
          </select>
        </div>
        <div class="filter-field" id="user-group-filter-field" hidden>
          <label for="user-group-filter">กลุ่มย่อย</label>
          <select id="user-group-filter"><option value="">ทุกกลุ่ม</option></select>
        </div>
      </div>
      <div class="bulk-access-tools row" id="bulk-access-tools" hidden>
        <button type="button" id="bulk-select-visible">เลือกทุกบัญชีที่แสดง</button>
        <button type="button" id="bulk-clear" disabled>ล้างการเลือกบัญชี</button>
        <span id="bulk-count" class="muted" role="status">เลือก 0 บัญชี</span>
      </div>
      <form id="bulk-access-form" class="bulk-access-form edit" aria-label="จัดการสิทธิ์แบบกลุ่ม" hidden>
        <div class="filter-field">
          <label for="bulk-access-action">การดำเนินการกับบัญชีที่เลือก</label>
          <select id="bulk-access-action">
            <option value="grant_tabs">เพิ่มสิทธิ์เข้าถึงแท็บ</option>
            <option value="revoke_tabs">ถอนสิทธิ์เข้าถึงแท็บ</option>
            <option value="suspend">ระงับบัญชี</option>
            <option value="reactivate">เปิดใช้งานบัญชี</option>
            <option value="grant_co_admin">แต่งตั้ง Co-Admin</option>
            <option value="revoke_co_admin">ถอนสิทธิ์ Co-Admin</option>
          </select>
        </div>
        <div id="bulk-tab-fields"></div>
        <div class="row"><button type="submit" class="primary">ใช้กับบัญชีที่เลือก</button></div>
      </form>
      <p class="account-empty muted" id="user-empty" hidden>ไม่พบบัญชีที่ตรงกับตัวกรอง</p>
      <div id="users"></div>
    </section>
  </main>
  <dialog id="activation-dialog" class="panel" aria-labelledby="activation-title" aria-describedby="activation-description">
    <h2 id="activation-title">ส่งรหัสเริ่มต้น</h2>
    <p id="activation-description">ส่ง Username และรหัสเริ่มต้นให้เจ้าของบัญชีโดยตรง รหัสจะแสดงครั้งเดียวและใช้ได้ครั้งเดียว</p>
    <dl class="facts">
      <dt>Username</dt><dd id="activation-username"></dd>
      <dt>รหัสเริ่มต้น</dt><dd><code id="activation-code"></code></dd>
      <dt>หมดอายุ</dt><dd><time id="activation-expiry"></time> น. (เวลาไทย)</dd>
    </dl>
    <p class="feedback" id="activation-copy-message" role="status"></p>
    <form method="dialog" class="row">
      <button type="button" id="copy-activation-code" hidden>คัดลอกรหัสเริ่มต้น</button>
      <button class="primary" autofocus>ปิด</button>
    </form>
  </dialog>
</body>
</html>

`;

export default adminDocument;

