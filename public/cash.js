const $ = id => document.getElementById(id);
const detail = $('detail');
const states = {
  draft: 'ฉบับร่าง', submitted: 'รอ HR ตรวจ', returned: 'ส่งกลับแก้ไข',
  approved: 'รอบัญชีจ่าย', paid: 'จ่ายแล้ว', closed: 'ปิดรายการ'
};
const events = {
  create: 'สร้างใบเบิก', edit: 'แก้ไขใบเบิก', attach: 'แนบหลักฐาน', submit: 'ส่งตรวจ',
  return: 'ส่งกลับแก้ไข', approve: 'อนุมัติ', pay: 'ยืนยันจ่าย', close: 'ปิดรายการ'
};
const money = new Intl.NumberFormat('th-TH', { style: 'currency', currency: 'THB' });
const time = new Intl.DateTimeFormat('th-TH', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Bangkok' });
let user;
let selected = null;
let pending = false;

function element(tag, content, className) {
  const node = document.createElement(tag);
  if (content !== undefined) node.textContent = content;
  if (className) node.className = className;
  return node;
}

function number(request) {
  return 'PC-' + String(request.number).padStart(5, '0');
}

async function run(action) {
  if (pending) return;
  pending = true;
  $('page-message').textContent = '';
  const controls = Array.from(document.querySelectorAll('button')).filter(button => !button.disabled);
  controls.forEach(button => { button.disabled = true; });
  try {
    await action();
  } catch (error) {
    if (error.status === 401) location.replace('/');
    else $('page-message').textContent = error.message;
  } finally {
    controls.forEach(button => { button.disabled = false; });
    pending = false;
  }
}

async function list() {
  const requests = await uatRequest('/cash');
  $('empty').hidden = requests.length !== 0;
  $('empty').textContent = 'ยังไม่มีใบเบิก';
  $('requests').replaceChildren(...requests.map(request => {
    const item = element('li');
    const button = element('button');
    button.setAttribute('aria-current', String(request.id === selected));
    const summary = element('div', undefined, 'request-summary');
    const status = element('span', states[request.status], 'status');
    status.dataset.status = request.status;
    summary.append(element('strong', number(request)), status);
    button.append(summary, element('span', request.description), element('span', money.format(request.amount_satang / 100), 'muted'));
    button.addEventListener('click', () => run(() => openRequest(request.id)));
    item.append(button);
    return item;
  }));
}

function editForm(request) {
  const form = element('form', undefined, 'edit');
  form.innerHTML = '<label>รายละเอียดค่าใช้จ่าย<textarea name="description" rows="3" maxlength="500" required></textarea></label>' +
    '<label>จำนวนเงิน (บาท)<input name="amount" inputmode="decimal" placeholder="0.00" required></label>' +
    '<label>หลักฐาน PDF, JPG หรือ PNG (ไม่เกิน 5 MB)<input name="receipt" type="file" accept="application/pdf,image/jpeg,image/png"></label>' +
    '<div class="row"><button type="submit">บันทึก</button><button type="submit" name="send" class="primary">บันทึกและส่งตรวจ</button></div>';
  const id = request?.id || crypto.randomUUID();
  if (request) {
    form.elements.description.value = request.description;
    form.elements.amount.value = (request.amount_satang / 100).toFixed(2);
  }
  form.addEventListener('submit', event => {
    event.preventDefault();
    run(async () => {
      const value = form.elements.amount.value.trim();
      if (!/^\d{1,8}(\.\d{1,2})?$/.test(value)) throw new Error('ระบุจำนวนเงินเป็นบาท ทศนิยมได้ไม่เกิน 2 ตำแหน่ง');
      const [baht, satang = ''] = value.split('.');
      const amountSatang = Number(baht) * 100 + Number(satang.padEnd(2, '0'));
      if (amountSatang < 1 || amountSatang > 2147483647) throw new Error('จำนวนเงินอยู่นอกช่วงที่บันทึกได้');
      const file = form.elements.receipt.files[0];
      if (file && (file.size > 5242880 || !['application/pdf', 'image/jpeg', 'image/png'].includes(file.type))) {
        throw new Error('เลือกไฟล์ PDF, JPG หรือ PNG ขนาดไม่เกิน 5 MB');
      }
      const send = event.submitter?.name === 'send';
      if (send && !file && !request?.receipt_path) throw new Error('กรุณาแนบหลักฐานก่อนส่งตรวจ');
      await uatRequest('/cash/' + id, 'PUT', { description: form.elements.description.value, amountSatang });
      if (file) await uatRequest('/cash/' + id + '/receipt', 'POST', file);
      if (send) await uatRequest('/cash/' + id + '/transition', 'POST', { action: 'submit' });
      await openRequest(id);
    });
  });
  return form;
}

function actionForm(request) {
  const form = element('form', undefined, 'edit actions');
  let actions;
  if (user.cash_role === 'reviewer' && request.status === 'submitted' && request.requester_id !== user.user_id) {
    form.innerHTML = '<label>หมายเหตุการตรวจ<textarea rows="2" maxlength="500" name="note"></textarea></label>';
    actions = [['return', 'ส่งกลับแก้ไข'], ['approve', 'อนุมัติ']];
  } else if (user.cash_role === 'accounting' && request.status === 'approved') {
    form.innerHTML = '<label>เลขอ้างอิงการจ่าย<input name="note" maxlength="100" required></label>';
    actions = [['pay', 'ยืนยันจ่าย']];
  } else if (user.cash_role === 'accounting' && request.status === 'paid') {
    actions = [['close', 'ปิดรายการ']];
  } else {
    return null;
  }
  const row = element('div', undefined, 'row');
  for (const [value, label] of actions) {
    const button = element('button', label, value === 'return' ? '' : 'primary');
    button.value = value;
    row.append(button);
  }
  form.append(row);
  form.addEventListener('submit', event => {
    event.preventDefault();
    run(async () => {
      await uatRequest('/cash/' + request.id + '/transition', 'POST', {
        action: event.submitter?.value || actions.at(-1)[0], note: form.elements.note?.value || ''
      });
      await openRequest(request.id);
    });
  });
  return form;
}

async function openRequest(id) {
  const { request, history } = await uatRequest('/cash/' + id);
  selected = id;
  const title = element('h2', number(request) + ' · ' + states[request.status]);
  const facts = element('dl', undefined, 'facts');
  for (const [label, value] of [
    ['ผู้ขอเบิก', request.requester_name + ' · ' + request.department],
    ['รายละเอียด', request.description],
    ['จำนวนเงิน', money.format(request.amount_satang / 100)],
    ['เลขอ้างอิงการจ่าย', request.payment_ref]
  ]) {
    if (value) facts.append(element('dt', label), element('dd', value));
  }
  detail.replaceChildren(title, facts);
  if (request.receipt_path) {
    const link = element('a', 'ดาวน์โหลดหลักฐาน');
    link.href = '/api/cash/' + id + '/receipt';
    detail.append(link);
  }
  if (request.requester_id === user.user_id && ['draft', 'returned'].includes(request.status)) {
    detail.append(element('h3', 'แก้ไขใบเบิก'), editForm(request));
  }
  const actions = actionForm(request);
  if (actions) detail.append(actions);
  const log = element('ol', undefined, 'history');
  for (const event of history) {
    const item = element('li', events[event.action] + ' · ' + event.actor_name + (event.note ? ' · ' + event.note : ''));
    item.append(element('time', time.format(new Date(event.created_at))));
    log.append(item);
  }
  detail.append(element('h3', 'ประวัติรายการ'), log);
  await list();
}

$('new').addEventListener('click', () => run(async () => {
  selected = null;
  detail.replaceChildren(element('h2', 'สร้างใบเบิก'), editForm());
  await list();
}));
$('refresh').addEventListener('click', () => run(() => selected ? openRequest(selected) : list()));
run(async () => {
  user = await uatRequest('/me');
  $('account').textContent = user.full_name + ' · ' + user.department;
  $('new').hidden = user.cash_role !== 'requester';
  await list();
});

