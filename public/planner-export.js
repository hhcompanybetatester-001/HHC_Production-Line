const plannerExportLabels = { ch: 'ช่องทาง', t: 'ประเภทคลิป', o: 'ข้อมูลรายวัน', w: 'งานอื่นๆ', pp: 'ผู้รับผิดชอบ', settings: 'ตั้งค่า' };

function plannerExportDate(value) {
  if (!value) return '';
  const text = String(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  const date = new Date(text + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === text ? date : text;
}

function plannerExportText(value) {
  if (value instanceof Date) return String(value.getUTCDate()).padStart(2, '0') + '/' + String(value.getUTCMonth() + 1).padStart(2, '0') + '/' + value.getUTCFullYear();
  return String(value ?? '');
}

function plannerExportTables(state, context = {}) {
  const { ch = [], t = [], o = [], w = [], pp = [], st = [], cfg = {} } = state;
  const channels = new Map((context.channels || ch).map(item => [item.id, item.n || item.s]));
  const people = new Map((context.people || pp).map(item => [item.id, item.n]));
  const templates = new Map((context.templates || t).map(item => [item.id, item]));
  const weekdays = ['อาทิตย์', 'จันทร์', 'อังคาร', 'พุธ', 'พฤหัสบดี', 'ศุกร์', 'เสาร์'];
  const names = (ids, map, kind, empty = 'ยังไม่กำหนด') => (ids || []).length
    ? ids.map(id => map.get(id) || 'ไม่พบชื่อ' + kind + ' (' + id + ')').join(', ') : empty;
  const days = values => (values || []).map(day => weekdays[day] || 'วันที่ไม่ถูกต้อง (' + day + ')').join(', ');
  const enabled = value => [true, 1, '1', 'true'].includes(value);
  const number = value => value === '' || value == null ? '' : Number.isFinite(Number(value)) ? Number(value) : String(value);
  const dates = values => (values || []).slice().sort().map(value => plannerExportText(plannerExportDate(value))).join('\n');
  const schedule = type => {
    const recurring = type.f === 'm' ? type.md?.length ? 'ทุกเดือน: วันที่ ' + type.md.join(', ') : ''
      : type.d?.length ? 'ทุกสัปดาห์: ' + days(type.d) : '';
    return recurring || (type.dt?.length ? 'ตามวันที่กำหนด' : 'ยังไม่กำหนด');
  };
  const settings = value => value == null ? '' : Array.isArray(value) ? value.map(settings).join(', ')
    : typeof value === 'object' ? Object.entries(value).map(([key, item]) => key + ': ' + settings(item)).join('\n')
      : typeof value === 'boolean' ? value ? 'ใช่' : 'ไม่ใช่' : String(value);
  return {
    'ช่องทาง': [
      ['ลำดับ', 'ชื่อช่องทาง', 'ตัวย่อ', 'แพลตฟอร์ม', 'สถานะการใช้งาน'],
      ...ch.map((item, index) => [index + 1, item.n, item.s, item.p || 'อื่นๆ', enabled(item.on) ? 'เปิดใช้งาน' : 'ปิดใช้งาน']),
    ],
    'ประเภทคลิป': [
      ['ลำดับ', 'ประเภทคลิป', 'สถานะ', 'ช่องทางเผยแพร่', 'ผู้รับผิดชอบ', 'ตารางการลง', 'วันที่กำหนดเพิ่มเติม',
        'เริ่มแคมเปญ', 'สิ้นสุดแคมเปญ', 'สถานะแคมเปญ', 'หมวดหมู่', 'เวลาตัด (ชม.)', 'รายละเอียด'],
      ...t.map((item, index) => [
        index + 1, item.n, item.st || 'ยังไม่กำหนด', names(item.chs, channels, 'ช่องทาง'),
        names(item.ded, people, 'ผู้รับผิดชอบ', 'ยังไม่มอบหมาย'), schedule(item), dates(item.dt),
        plannerExportDate(item.from), plannerExportDate(item.to), enabled(item.done) ? 'เสร็จสิ้น' : 'กำลังดำเนินการ',
        (item.tags || []).join(', '), number(item.eh), item.note || '',
      ]),
    ],
    'ข้อมูลรายวัน': [
      ['ลำดับ', 'วันที่ลงคลิป', 'ประเภทคลิป', 'คลิปที่ในวัน', 'สถานะ', 'การลงงาน', 'ช่องทางเผยแพร่', 'ผู้รับผิดชอบ',
        'เริ่มตัด', 'ตัดถึง', 'เวลาตัด (ชม.)', 'ยอดวิวรวม', 'ยอดวิวแยกช่องทาง', 'คะแนน', 'วันที่บันทึกยอด', 'รายละเอียด'],
      ...o.map((item, index) => {
        const type = templates.get(item.tid) || {};
        const editors = enabled(item.edx) || item.ed?.length ? item.ed || [] : type.ded || [];
        const selectedChannels = item.ch?.length ? item.ch : type.chs || [];
        const metrics = Object.entries(item.vp || {}).filter(([, value]) => value !== '' && value != null && Number.isFinite(Number(value)));
        const views = item.vm === 'p' && item.vp ? metrics.length ? metrics.reduce((sum, [, value]) => sum + Number(value), 0) : '' : number(item.v);
        return [
          index + 1, plannerExportDate(item.k), type.n || 'ไม่พบชื่อประเภทคลิป (' + item.tid + ')', item.n || 1,
          item.st || type.st || 'ยังไม่กำหนด', enabled(item.skip) ? 'งดลง' : 'ลงตามแผน',
          names(selectedChannels, channels, 'ช่องทาง'), names(editors, people, 'ผู้รับผิดชอบ', 'ยังไม่มอบหมาย'),
          plannerExportDate(item.et || item.k), plannerExportDate(item.ete || item.et || item.k), number(item.oeh ?? type.eh),
          views, item.vm === 'p' ? metrics.map(([id, value]) => (channels.get(id) || 'ไม่พบชื่อช่องทาง (' + id + ')') + ': ' + Number(value).toLocaleString('th-TH')).join('\n') : '',
          number(item.sc), plannerExportDate(item.rd), item.note || type.note || '',
        ];
      }),
    ],
    'งานอื่นๆ': [
      ['ลำดับ', 'ชื่องาน', 'หมวดหมู่', 'ผู้รับผิดชอบ', 'เริ่มงาน', 'สิ้นสุดงาน', 'สถานะ', 'เวลาทำงาน (ชม.)', 'แหล่งที่มา', 'รายละเอียด'],
      ...w.map((item, index) => [index + 1, item.n, item.g || '', names(item.a, people, 'ผู้รับผิดชอบ', 'ยังไม่มอบหมาย'),
        plannerExportDate(item.s), plannerExportDate(item.e || item.s), enabled(item.done) ? 'เสร็จแล้ว' : 'กำลังดำเนินการ',
        number(item.h), item.src === 'team' ? 'ทีมงานเพิ่ม' : item.src || 'ไม่ระบุ', item.note || '']),
    ],
    'ผู้รับผิดชอบ': [
      ['ลำดับ', 'ชื่อผู้รับผิดชอบ'],
      ...pp.map((item, index) => [index + 1, item.n]),
    ],
    'ตั้งค่า': [
      ['รายการตั้งค่า', 'ค่า', 'รายละเอียด'],
      ...st.map(item => ['สถานะงาน', item.n, 'นับเป็นลงแล้ว: ' + (enabled(item.d) ? 'ใช่' : 'ไม่ใช่') + ' · เฉพาะผู้ดูแล: ' + (enabled(item.adm) ? 'ใช่' : 'ไม่ใช่')]),
      ['วันทำงานประจำ', days(cfg.wd), ''],
      ...Object.entries(cfg).filter(([key]) => key !== 'wd').map(([key, value]) => ['การตั้งค่าเพิ่มเติม: ' + key, settings(value), '']),
    ],
  };
}

function plannerCsv(table) {
  const quote = value => {
    let text = plannerExportText(value);
    if (/^[\t\r\n]|^\s*[=+@-]/.test(text) && !/^-?\d+(?:\.\d+)?$/.test(text)) text = "'" + text;
    return '"' + text.replaceAll('"', '""') + '"';
  };
  return table.map(row => row.map(quote).join(',')).join('\r\n') + '\r\n';
}

function plannerWorkbook(name, table, metadata, library) {
  const workbook = new library.Workbook();
  workbook.creator = 'Hamhang';
  workbook.created = metadata.exportedAt || new Date();
  const worksheet = workbook.addWorksheet(name.slice(0, 31), {
    views: [{ state: 'frozen', xSplit: Math.min(table[0].includes('ประเภทคลิป') ? table[0].indexOf('ประเภทคลิป') + 1 : 2, table[0].length - 1), ySplit: 4 }],
    pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
  });
  const width = header => header === 'ลำดับ' ? 7 : /รายละเอียด|วันที่กำหนดเพิ่มเติม|ยอดวิวแยก/.test(header) ? 48
    : /ประเภทคลิป|ชื่องาน|ผู้รับผิดชอบ|ชื่อช่องทาง/.test(header) ? 28
      : /ตารางการลง|ช่องทางเผยแพร่|หมวดหมู่/.test(header) ? 32
        : /เริ่ม|สิ้นสุด|วันที่|ตัดถึง/.test(header) ? 16 : header === 'ค่า' ? 36 : 20;
  worksheet.columns = table[0].map(header => ({ width: width(header) }));
  const count = table[0].length;
  worksheet.mergeCells(1, 1, 1, count);
  worksheet.getCell('A1').value = 'Hamhang · ' + name;
  worksheet.getCell('A1').font = { name: 'Tahoma', size: 16, bold: true, color: { argb: 'FFFFFFFF' } };
  worksheet.getCell('A1').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF493474' } };
  worksheet.getCell('A1').alignment = { vertical: 'middle', indent: 1 };
  worksheet.getRow(1).height = 34;
  worksheet.mergeCells(2, 1, 2, count);
  const from = plannerExportText(plannerExportDate(metadata.from)), to = plannerExportText(plannerExportDate(metadata.to));
  const issued = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Bangkok', dateStyle: 'short', timeStyle: 'short' }).format(metadata.exportedAt || new Date());
  worksheet.getCell('A2').value = 'ช่วงอ้างอิง: ' + (from ? from + ' – ' + to : 'ข้อมูลที่เลือก') + ' · ' + (table.length - 1) + ' รายการ · ออกรายงาน ' + issued + ' (เวลาไทย)';
  worksheet.getCell('A2').font = { name: 'Tahoma', size: 10, color: { argb: 'FF5C5769' } };
  worksheet.getCell('A2').alignment = { vertical: 'middle', wrapText: true };
  worksheet.getRow(2).height = 30;
  worksheet.getRow(3).height = 8;
  table.forEach((values, index) => {
    const row = worksheet.getRow(index + 4); row.values = values.map(value => value === '' || value == null ? null : value);
    row.font = { name: 'Tahoma', size: 11, color: { argb: index ? 'FF252231' : 'FFFFFFFF' }, bold: index === 0 };
    row.alignment = { vertical: 'top', wrapText: true };
    let lines = 1;
    row.eachCell({ includeEmpty: true }, (cell, column) => {
      cell.border = { bottom: { style: 'thin', color: { argb: 'FFE4E0EB' } } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: index === 0 ? 'FF65468C' : index % 2 ? 'FFFFFFFF' : 'FFF5F2FA' } };
      if (cell.value instanceof Date) cell.numFmt = 'dd/mm/yyyy';
      if (typeof cell.value === 'number') cell.numFmt = Number.isInteger(cell.value) ? '#,##0' : '#,##0.##';
      const text = plannerExportText(cell.value);
      lines = Math.max(lines, ...text.split('\n').map(line => Math.ceil([...line].length / Math.max(8, worksheet.getColumn(column).width - 2))));
    });
    row.height = index === 0 ? 34 : Math.min(409, Math.max(30, lines * 16 + 12));
  });
  worksheet.autoFilter = { from: { row: 4, column: 1 }, to: { row: table.length + 3, column: count } };
  worksheet.pageSetup.printTitlesRow = '1:4';
  return workbook;
}

let plannerExcelLoading;
function plannerExcelLibrary() {
  if (window.ExcelJS) return Promise.resolve(window.ExcelJS);
  if (!plannerExcelLoading) plannerExcelLoading = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = '/vendor/exceljs-4.4.0.min.js'; script.async = true;
    const fail = () => { script.remove(); plannerExcelLoading = null; reject(new Error('โหลดตัวสร้างไฟล์ Excel ไม่สำเร็จ กรุณาลองอีกครั้ง หรือดาวน์โหลด CSV')); };
    script.onload = () => window.ExcelJS ? resolve(window.ExcelJS) : fail();
    script.onerror = fail;
    document.head.append(script);
  });
  return plannerExcelLoading;
}

function plannerDownload(blob, filename) {
  const url = URL.createObjectURL(blob), link = document.createElement('a');
  link.download = filename; link.href = url; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function openTableExport() {
  const tab = view, range = selectedPlannerRange(tab);
  mod('<h3>ดาวน์โหลด Excel / CSV</h3><p class="planner-export-note">Excel จัดรูปแบบพร้อมใช้งาน · CSV สำหรับนำข้อมูลไปใช้ต่อ</p><label for="exportSheet">ข้อมูลที่ต้องการ</label><select id="exportSheet">'
    + plannerExportTablesAllowed.map(id => '<option value="' + esc(id) + '">' + esc(plannerExportLabels[id]) + '</option>').join('')
    + '</select><div id="csvPreview"></div><div class="row end"><button type="button" onclick="closeM()">ปิด</button>'
    + '<button type="button" class="pri" id="prepareCsv">แสดงตัวอย่าง</button></div>');
  const sheet = $('exportSheet'), button = $('prepareCsv');
  sheet.addEventListener('change', () => $('csvPreview').replaceChildren());
  button.addEventListener('click', async () => {
    const id = sheet.value; button.disabled = true;
    try {
      const query = new URLSearchParams(plannerWindowQuery(tab, range)); query.set('table', id);
      const { state, context } = await uatRequest('/planner/export?' + query);
      if (sheet.isConnected && sheet.value === id) previewPlannerCsv(plannerExportLabels[id], plannerExportTables(state, context)[plannerExportLabels[id]], { from: range[0], to: range[1], exportedAt: new Date() });
    } catch (error) { if (sheet.isConnected) $('csvPreview').textContent = error.message; }
    finally { button.disabled = false; }
  });
}

function previewPlannerCsv(name, table, metadata) {
  const make = (tag, text, className) => { const node = document.createElement(tag); if (text !== undefined) node.textContent = text; if (className) node.className = className; return node; };
  const root = $('csvPreview'), csv = plannerCsv(table);
  const label = make('p', name + ' · ' + (table.length - 1) + ' รายการ · ' + table[0].length + ' คอลัมน์', 'planner-export-summary');
  const scroll = make('div', undefined, 'planner-export-scroll'), preview = make('table', undefined, 'planner-export-table');
  const head = make('thead'), headers = make('tr');
  for (const value of table[0]) { const cell = make('th', value); cell.scope = 'col'; headers.append(cell); }
  head.append(headers); const body = make('tbody');
  for (const values of table.slice(1, 21)) {
    const row = make('tr');
    for (const value of values) { const cell = make('td'), text = plannerExportText(value); cell.title = text; cell.append(make('div', text, 'planner-export-cell')); row.append(cell); }
    body.append(row);
  }
  preview.append(head, body); scroll.append(preview);
  const scope = name === 'ประเภทคลิป' ? 'ประเภทคลิปเป็นรายการตั้งค่าการลงทั้งหมดที่คุณมองเห็น'
    : name === 'ข้อมูลรายวัน' ? 'ข้อมูลรายวันแสดงเฉพาะรายการที่มีการบันทึกรายวันในช่วงที่เลือก' : 'ข้อมูลตามช่วงวันที่และสิทธิ์ที่เลือก';
  const note = make('p', scope + ' · ตัวอย่างย่อไม่เกิน 20 รายการ ไฟล์ดาวน์โหลดมีข้อมูลครบ', 'planner-export-note');
  const actions = make('div', undefined, 'planner-export-actions'), feedback = make('p', '', 'planner-export-feedback');
  feedback.setAttribute('role', 'status');
  const excel = make('button', 'ดาวน์โหลด Excel (.xlsx)', 'pri'); excel.type = 'button'; excel.id = 'downloadPlannerExcel';
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Bangkok', year: 'numeric', month: '2-digit', day: '2-digit' }).format(metadata.exportedAt);
  excel.addEventListener('click', async () => {
    excel.disabled = true; feedback.textContent = 'กำลังสร้างไฟล์ Excel…';
    try {
      const library = await plannerExcelLibrary();
      const workbook = plannerWorkbook(name, table, metadata, library), buffer = await workbook.xlsx.writeBuffer();
      if (excel.isConnected) { plannerDownload(new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), 'Hamhang-' + name + '-' + date + '.xlsx'); feedback.textContent = 'สร้างไฟล์ Excel แล้ว'; }
    } catch (error) { if (excel.isConnected) feedback.textContent = error.message; }
    finally { excel.disabled = false; }
  });
  const download = make('button', 'ดาวน์โหลด CSV (.csv)'); download.type = 'button'; download.id = 'downloadPlannerCsv';
  download.addEventListener('click', () => plannerDownload(new Blob(['\uFEFF', csv], { type: 'text/csv;charset=utf-8' }), 'Hamhang-' + name + '-' + date + '.csv'));
  actions.append(excel, download);
  const textDetails = make('details', undefined, 'planner-export-text'); textDetails.append(make('summary', 'ดูข้อความ CSV'));
  const text = make('textarea'); text.id = 'csvText'; text.value = csv; text.readOnly = true; text.rows = 5; text.setAttribute('aria-label', 'ข้อความ CSV');
  const select = make('button', 'เลือกข้อความ CSV'); select.type = 'button'; select.addEventListener('click', () => { text.focus(); text.select(); });
  textDetails.append(text, select);
  root.replaceChildren(label, scroll, note, actions, feedback, textDetails);
}

