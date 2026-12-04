const uatErrors = {
  invalid_credentials: document.documentElement.dataset.appEnv === 'PROD'
    ? 'Username อีเมล รหัสผ่าน หรือรหัสเริ่มต้นไม่ถูกต้อง'
    : 'ชื่อผู้ใช้หรือข้อมูลเข้าสู่ระบบไม่ถูกต้อง หากตั้ง PIN แล้วให้ใช้ Username',
  sign_in_required: 'หมดเวลาเข้าสู่ระบบ กรุณาเข้าสู่ระบบใหม่',
  forbidden: 'บัญชีนี้ไม่มีสิทธิ์ทำรายการ',
  planner_conflict: 'ผู้ใช้อีกคนบันทึกก่อนแล้ว กรุณาโหลดแพลนล่าสุดและแก้ไขอีกครั้ง',
  no_deleted_clip: 'ยังไม่มีประเภทคลิปที่กู้คืนได้',
  clip_already_present: 'ประเภทคลิปนี้อยู่ในแพลนแล้ว',
  invalid_task: 'กรุณากรอกข้อมูลงานและกำหนดส่งให้ครบ',
  invalid_personal_task: 'กรุณาตรวจชื่องาน รายละเอียด และวันที่ตั้งใจทำ',
  invalid_page: 'เลขหน้าไม่ถูกต้อง',
  invalid_task_assignee: 'บัญชีนี้ไม่พร้อมรับมอบหมายงาน',
  task_not_found: 'ไม่พบงานที่คุณรับผิดชอบ',
  task_plan_after_due: 'วันที่วางแผนทำงานต้องไม่เลยวันกำหนดส่ง',
  invalid_account: 'ข้อมูลบัญชีหรือสิทธิ์ผู้ใช้ไม่ถูกต้อง',
  invalid_password: 'รหัสผ่านต้องมีความยาว 12–256 ตัวอักษร',
  account_password_policy: 'รหัสผ่านต้องยาวอย่างน้อย 8 ตัวอักษร มีพิมพ์ใหญ่ พิมพ์เล็ก ตัวเลข และอักขระพิเศษอย่างละ 1 ตัว (ไม่เกิน 72 ไบต์)',
  account_pin_policy: 'ตั้ง PIN เป็นตัวเลข 6 หลักที่เดายาก',
  account_credential_changed: 'รูปแบบการเข้าสู่ระบบของบัญชีเปลี่ยนแล้ว กรุณาเริ่มอีกครั้ง',
  account_invalid_activation: 'รหัสเริ่มต้นไม่ถูกต้อง หมดอายุ หรือถูกใช้แล้ว กรุณาตรวจรหัสหรือติดต่อผู้ดูแล',
  account_conflict: 'Username หรือผู้รับผิดชอบนี้ถูกใช้แล้ว',
  account_username_taken: 'Username นี้มีผู้ใช้แล้ว',
  account_email_taken: 'อีเมลนี้มีบัญชีอยู่แล้ว',
  account_unavailable: 'ระบบบัญชีไม่พร้อมใช้งาน กรุณาลองใหม่',
  account_protected: 'บัญชีผู้ดูแลนี้ได้รับการป้องกัน',
  account_not_found: 'ไม่พบบัญชีนี้',
  account_deleted: 'บัญชีนี้ถูกลบแล้ว',
  account_inactive: 'เปิดใช้งานบัญชีก่อนรีเซ็ตรหัสผ่าน',
  account_invalid_person: 'ไม่พบรายชื่อผู้รับผิดชอบนี้ในแพลน',
  account_person_taken: 'รายชื่อในแพลนนี้เชื่อมกับบัญชีอื่นแล้ว',
  invalid_planner: 'ข้อมูลแพลนไม่ครบหรือมีรูปแบบไม่ถูกต้อง',
  invalid_planner_tabs: 'รายการแท็บแพลนไม่ถูกต้อง',
  invalid_planner_range: 'ช่วงวันที่แพลนไม่ถูกต้อง',
  invalid_bulk_access: 'กรุณาตรวจบัญชีและสิทธิ์ที่เลือกก่อนบันทึก',
  invalid_team_group: 'กรุณากรอกชื่อกลุ่มความยาว 1–80 ตัวอักษรและตรวจสอบรายชื่อสมาชิก',
  invalid_team_member: 'มีสมาชิกที่เลือกไม่ได้หรือมีรายชื่อซ้ำ กรุณาโหลดหน้าล่าสุดแล้วลองอีกครั้ง',
  team_group_name_taken: 'ชื่อกลุ่มนี้ถูกใช้แล้ว',
  team_group_not_found: 'ไม่พบกลุ่มนี้ กรุณาโหลดหน้าล่าสุด',
  planner_tab_forbidden: 'บัญชีนี้ไม่มีสิทธิ์เข้าแท็บนี้',
  planner_forbidden: 'บัญชีนี้ไม่มีสิทธิ์เปิดแพลนลงคลิป',
  invalid_cash_form: 'กรุณาระบุรายละเอียดและจำนวนเงิน',
  receipt_missing: 'กรุณาแนบหลักฐานก่อนส่งตรวจ',
  unsupported_receipt: 'เลือกไฟล์ PDF, JPG หรือ PNG ขนาดไม่เกิน 5 MB',
  body_too_large: 'ไฟล์หรือข้อมูลมีขนาดเกินกำหนด',
  return_reason_required: 'กรุณาระบุเหตุผลที่ส่งกลับ',
  payment_reference_required: 'กรุณาระบุเลขอ้างอิงการจ่าย',
  invalid_cash_transition: 'สถานะรายการเปลี่ยนแล้ว กรุณาเปิดรายการล่าสุด',
  not_configured: document.documentElement.dataset.appEnv === 'PROD'
    ? 'ยังไม่ได้เชื่อมต่อฐานข้อมูล' : 'ยังไม่ได้เชื่อมต่อฐานข้อมูล UAT',
  try_again_later: 'กรุณารอสักครู่แล้วลองเข้าสู่ระบบอีกครั้ง',
  review_invalid: 'กรุณาตรวจสอบข้อมูลรีวิว',
  review_forbidden: 'บัญชีนี้ไม่มีสิทธิ์ในรีวิวนี้',
  review_not_found: 'ไม่พบรีวิวหรือไฟล์นี้',
  review_conflict: 'ข้อมูลรีวิวเปลี่ยนแล้ว กรุณาโหลดข้อมูลล่าสุด',
  review_unavailable: 'ระบบรีวิวไม่พร้อมใช้งาน กรุณาลองใหม่',
  media_not_configured: 'ยังไม่ได้เชื่อมต่อ LAN Media Agent'
};

window.uatRequest = async function uatRequest(path, method = 'GET', data, options = {}) {
  const file = data instanceof Blob;
  const response = await fetch('/api' + path, {
    method, cache: 'no-store', signal: options.signal,
    headers: data === undefined ? {} : { 'content-type': file ? data.type : 'application/json' },
    body: file || data === undefined ? data : JSON.stringify(data)
  });
  const value = await response.json();
  if (response.ok) {
    if (path === '/me' && value?.session_source === 'hub') {
      const label = () => {
        const translated = window.HamhangLocale?.text('authReturnHub');
        const text = translated && translated !== 'authReturnHub' ? translated
          : document.documentElement.lang === 'en' ? 'Return to Hub (does not sign out of Hub)' : 'กลับ Hub (ไม่ออกจากระบบ Hub)';
        for (const button of document.querySelectorAll('#logout, #plannerLogout, #admin-logout')) {
          button.dataset.i18n = 'authReturnHub';
          button.textContent = text;
        }
      };
      label();
      if (!window.HamhangLocale) window.addEventListener('hamhang:locale-ready', label, { once: true });
    }
    return value;
  }
  if (response.status === 401 && value.error === 'sign_in_required') {
    window.dispatchEvent(new Event('uat:sign-in-required'));
  }
  const retryAfter = response.headers.get('retry-after');
  const workflow = typeof path === 'string' && (path === '/workflows' || path.startsWith('/workflows/'));
  const review = typeof path === 'string' && (path === '/review' || path.startsWith('/review/'));
  const workflowMessage = (workflow || review) && typeof value.message === 'string' && value.message.length <= 300
    ? value.message : '';
  const message = value.error === 'try_again_later' && /^[1-9]\d{0,3}$/.test(retryAfter)
    ? `คำขอถี่เกินไป กรุณาลองใหม่ใน ${retryAfter} วินาที`
    : workflowMessage || uatErrors[value.error] || 'ดำเนินการไม่สำเร็จ กรุณาลองใหม่';
  const error = new Error(message);
  error.code = value.error;
  error.status = response.status;
  if (value.session_mode === 'hub') error.session_mode = 'hub';
  if (workflow && Array.isArray(value.details)) {
    error.details = value.details.slice(0, 100).filter(item => item &&
      typeof item.field === 'string' && item.field.length <= 100 &&
      typeof item.message === 'string' && item.message.length <= 300
    ).map(({ field, message }) => ({ field, message }));
  }
  throw error;
};

window.uatLogout = async function uatLogout() {
  const result = await window.uatRequest('/logout', 'POST');
  window.location.replace(result?.returnTo === '/auth/sso/return' ? '/auth/sso/return' : '/');
};

