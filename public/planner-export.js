function plannerExportTables(state) {
  const { ch = [], t = [], o = [], w = [], pp = [], st = [], cfg = {} } = state;
  const list = values => (values ?? []).join(',');
  const flag = value => value ? 1 : 0;
  return {
    'ช่อง': [
      ['id', 'ชื่อช่อง', 'ตัวย่อ', 'สี', 'เปิดใช้', 'แพลตฟอร์ม'],
      ...ch.map(c => [c.id, c.n, c.s, c.c, flag(c.on), c.p || 'อื่นๆ']),
    ],
    'คลิป': [
      ['id', 'ชื่อประเภท', 'สี', 'สถานะ', 'ช่อง', 'วันในสัปดาห์', 'วันเฉพาะ', 'รายละเอียด',
        'เริ่ม', 'ถึง', 'รอบ (w/m)', 'วันที่ในเดือน', 'จบแคมเปญ', 'หมวดหมู่',
        'ชั่วโมงตัด', 'ผู้รับผิดชอบเริ่มต้น (id คน)'],
      ...t.map(t => [
        t.id, t.n, t.c, t.st, list(t.chs), list(t.d), list(t.dt), t.note, t.from, t.to,
        t.f, list(t.md), flag(t.done), list(t.tags), t.eh, list(t.ded),
      ]),
    ],
    'รายวัน': [
      ['idประเภท', 'วันที่', 'สถานะ', 'โน้ต', 'ไม่ลง', 'ยอดวิว', 'คะแนน', 'วันที่บันทึกยอด',
        'ลำดับคลิปในวัน', 'โหมดยอดวิว (p=แยกแพลตฟอร์ม)', 'ยอดวิวแยกแพลตฟอร์ม (JSON)',
        'คนตัด (id คน)', 'ช่องที่ลงเฉพาะวัน (id ช่อง)', 'วันทำงานตัด (YYYY-MM-DD)',
        'ชั่วโมงตัดเฉพาะวัน', 'วันตัดถึง (ตัดหลายวัน)'],
      ...o.map(o => [
        o.tid, o.k, o.st, o.note, flag(o.skip), o.v, o.sc, o.rd, o.n || 1, o.vm,
        o.vp ? JSON.stringify(o.vp) : '', list(o.ed) || (o.edx ? '*' : ''), list(o.ch), o.et, o.oeh, o.ete,
      ]),
    ],
    'งาน': [
      ['id', 'ชื่องาน', 'หมวดหมู่', 'เริ่ม', 'ถึง', 'โน้ต', 'สี', 'เสร็จ',
        'ผู้รับผิดชอบ (id คน)', 'ชั่วโมงทำงาน', 'แหล่งที่มา (team = ทีมงานเพิ่ม)'],
      ...w.map(w => [w.id, w.n, w.g, w.s, w.e || w.s, w.note, w.c, flag(w.done), list(w.a), w.h ?? 0, w.src]),
    ],
    'คน': [
      ['id', 'ชื่อ', 'สี'],
      ...pp.map(p => [p.id, p.n, p.c]),
    ],
    'ตั้งค่า': [
      ['คีย์', 'ค่า'],
      ['statuses', JSON.stringify(st)],
      ['cfg', JSON.stringify(cfg)],
    ],
  };
}

function plannerCsv(table) {
  const quote = value => {
    let text = String(value ?? '');
    if (/^[\t\r\n]|^\s*[=+@-]/.test(text) && !/^-?\d+(?:\.\d+)?$/.test(text)) {
      text = "'" + text;
    }
    return '"' + text.replaceAll('"', '""') + '"';
  };
  return table.map(row => row.map(quote).join(',')).join('\r\n') + '\r\n';
}

function openTableExport() {
  const labels = { ch: 'ช่อง', t: 'คลิป', o: 'รายวัน', w: 'งาน', pp: 'คน', settings: 'ตั้งค่า' };
  const tab = view;
  const range = selectedPlannerRange(tab);
  mod('<h3>ส่งออกตาราง CSV</h3><label for="exportSheet">แผ่นงาน</label><select id="exportSheet">'
    + plannerExportTablesAllowed.map(id => '<option value="' + esc(id) + '">' + esc(labels[id]) + '</option>').join('')
    + '</select><div id="csvPreview"></div><div class="row end">'
    + '<button type="button" onclick="closeM()">ปิด</button>'
    + '<button type="button" class="pri" id="prepareCsv">สร้าง CSV</button></div>');
  const sheet = $('exportSheet');
  const button = $('prepareCsv');
  sheet.addEventListener('change', () => $('csvPreview').replaceChildren());
  button.addEventListener('click', async () => {
    const id = sheet.value;
    button.disabled = true;
    try {
      const query = new URLSearchParams(plannerWindowQuery(tab, range));
      query.set('table', id);
      const { state } = await uatRequest('/planner/export?' + query);
      if (sheet.isConnected && sheet.value === id) previewPlannerCsv(labels[id], plannerExportTables(state)[labels[id]]);
    } catch (error) {
      if (sheet.isConnected) $('csvPreview').textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
}

function previewPlannerCsv(name, table) {
  const csv = plannerCsv(table);
  const label = document.createElement('label');
  label.htmlFor = 'csvText';
  label.textContent = name + ' · ' + (table.length - 1) + ' แถว · ' + table[0].length + ' คอลัมน์';
  const preview = document.createElement('textarea');
  preview.id = 'csvText';
  preview.value = csv;
  preview.readOnly = true;
  preview.rows = 7;
  const actions = document.createElement('div');
  actions.className = 'row';
  const download = document.createElement('button');
  download.type = 'button';
  download.textContent = 'ดาวน์โหลด CSV';
  download.addEventListener('click', () => {
    const url = URL.createObjectURL(new Blob(['\uFEFF', csv], { type: 'text/csv;charset=utf-8' }));
    const link = document.createElement('a');
    link.download = 'clip-planner-' + name + '.csv';
    link.href = url;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  const select = document.createElement('button');
  select.type = 'button';
  select.textContent = 'เลือกข้อความ CSV';
  select.addEventListener('click', () => { preview.focus(); preview.select(); });
  actions.append(download, select);
  $('csvPreview').replaceChildren(label, preview, actions);
}

