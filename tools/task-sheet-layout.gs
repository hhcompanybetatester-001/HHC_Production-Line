const TASK_REPORT_HEADERS_ = [
  'ลำดับเหตุการณ์', 'วันเวลา (เวลาไทย)', 'ชื่อผู้ใช้', 'ชื่อพนักงาน',
  'ชื่องาน', 'การเปลี่ยนแปลง', 'แหล่งที่มา', 'รหัสงาน',
];
const TASK_REPORT_COUNTS_ = ['เหตุการณ์ทั้งหมด', 'ติ๊กเสร็จ', 'เอาติ๊กออก', 'ล่าสุด (เวลาไทย)'];
const TASK_REPORT_WIDTHS_ = [145, 190, 155, 185, 320, 145, 145, 180];
const TASK_REPORT_DATE_FORMAT_ = 'dd/MM/yyyy HH:mm:ss';
const TASK_REPORT_DASHBOARD_TITLE_ = 'Hamhang UAT';

function prepareTaskSheets_(book, staff) {
  if (book.getSpreadsheetTimeZone() !== 'Asia/Bangkok') {
    book.setSpreadsheetTimeZone('Asia/Bangkok');
  }

  if (!book.getSheetByName('Dashboard')) {
    const tabs = book.getSheets();
    if (tabs.length === 1 && tabs[0].getName() === 'ชีต1' && tabs[0].getLastRow() === 0) {
      tabs[0].setName('Dashboard');
    } else {
      book.insertSheet('Dashboard', 0);
    }
  }

  const history = book.getSheetByName('Activities History') || book.insertSheet('Activities History', 1);
  if (history.getLastRow() === 0) {
    setTaskReportWidths_(history, TASK_REPORT_WIDTHS_);
    history.setFrozenRows(1);
    history.getRange(2, 2, history.getMaxRows() - 1, 1).setNumberFormat(TASK_REPORT_DATE_FORMAT_);
    writeTaskReportLabels_(history, 1, 1, TASK_REPORT_HEADERS_);
  } else if (history.getRange(1, 1, 1, TASK_REPORT_HEADERS_.length).getValues()[0]
    .some((heading, index) => heading !== TASK_REPORT_HEADERS_[index])) {
    throw new Error('Activities History headers do not match the Hamhang UAT reporting layout.');
  }

  ensureStaffReports_(book, staff);
  return history;
}

function ensureStaffReports_(book, staff) {
  const history = book.getSheetByName('Activities History');
  const dashboard = book.getSheetByName('Dashboard');
  if (!history || !dashboard) throw new Error('Prepare the Hamhang UAT workbook before updating staff reports.');

  const roster = [...new Map(staff.map((member) => [member.username, member])).values()];
  for (const member of roster) {
    if (!/^[a-z0-9][a-z0-9._-]{2,49}$/.test(member.username) || member.username === 'dashboard') {
      throw new Error(`Cannot use ${member.username} as a Hamhang staff tab title.`);
    }
  }

  const minimumDashboardRows = roster.length + 8;
  if (minimumDashboardRows > dashboard.getMaxRows()) {
    dashboard.insertRowsAfter(dashboard.getMaxRows(), minimumDashboardRows - dashboard.getMaxRows());
  }
  initializeTaskDashboard_(dashboard);
  const oldRoster = dashboard.getRange(2, 17, dashboard.getMaxRows() - 1, 2).getValues();
  while (oldRoster.length && oldRoster[oldRoster.length - 1][0] === '') oldRoster.pop();
  const expectedRoster = roster.map((member) => [member.username, member.full_name || member.username]);
  if (JSON.stringify(oldRoster) !== JSON.stringify(expectedRoster)) {
    const rows = expectedRoster.map(([username, name]) => [username, taskReportLiteral_(name)]);
    while (rows.length < oldRoster.length) rows.push(['', '']);
    if (rows.length) dashboard.getRange(2, 17, rows.length, 2).setValues(rows);
  }

  const minimumReportRows = history.getLastRow() + 6;
  for (const member of roster) {
    const report = book.getSheetByName(member.username) || book.insertSheet(member.username);
    if (minimumReportRows > report.getMaxRows()) {
      const moreRows = Math.ceil((minimumReportRows - report.getMaxRows()) / 1000) * 1000;
      report.insertRowsAfter(report.getMaxRows(), moreRows);
    }
    initializeStaffTaskReport_(report, member);
  }
}

function initializeTaskDashboard_(sheet) {
  const title = sheet.getRange(1, 1).getValue();
  const version = sheet.getRange(1, 18).getValue();
  if (title === TASK_REPORT_DASHBOARD_TITLE_ && version === 'ชื่อพนักงาน') return;
  if (title !== TASK_REPORT_DASHBOARD_TITLE_ && sheet.getLastRow() > 0) {
    throw new Error('Dashboard already contains data outside the Hamhang UAT reporting layout.');
  }

  sheet.getRange(1, 1).setValue(TASK_REPORT_DASHBOARD_TITLE_).setFontSize(20).setFontWeight('bold');
  sheet.getRange(2, 1).setValue('ประวัติการติ๊กงาน · เวลาไทย (ICT)').setFontColor('#53636c');
  sheet.setHiddenGridlines(true);
  sheet.setFrozenRows(8);
  setTaskReportWidths_(sheet, [155, 155, 130, 190, 115, 190, 24, 185, 150, 300, 145, 145]);

  writeTaskReportLabels_(sheet, 4, 1, TASK_REPORT_COUNTS_);
  writeTaskReportFormulas_(sheet, 5, 1, [
    "=COUNT('Activities History'!A2:A)",
    "=COUNTIF('Activities History'!F2:F,\"ติ๊กเสร็จ\")",
    "=COUNTIF('Activities History'!F2:F,\"เอาติ๊กออก\")",
    "=IF(A5=0,\"\",XLOOKUP(MAX('Activities History'!A2:A),'Activities History'!A2:A,'Activities History'!B2:B,\"\"))",
  ]);
  sheet.getRange(5, 4).setNumberFormat(TASK_REPORT_DATE_FORMAT_);
  sheet.getRange(7, 1).setValue('สรุปตามพนักงาน').setFontWeight('bold');
  sheet.getRange(7, 8).setValue('กิจกรรมล่าสุด 25 รายการ').setFontWeight('bold');
  writeTaskReportLabels_(sheet, 8, 1, ['ชื่อผู้ใช้', 'ชื่อพนักงาน', 'ติ๊กเสร็จ', 'เอาติ๊กออก', 'รวม', 'ล่าสุด (เวลาไทย)']);
  writeTaskReportLabels_(sheet, 8, 8, ['วันเวลา (เวลาไทย)', 'ชื่อพนักงาน', 'ชื่องาน', 'การเปลี่ยนแปลง', 'แหล่งที่มา']);
  writeTaskReportFormulas_(sheet, 9, 1, [
    '=IFNA(LET(accounts,VSTACK($Q$2:$Q,\'Activities History\'!C2:C),SORT(UNIQUE(FILTER(accounts,accounts<>"")),1,TRUE)),"")',
    taskReportPerAccount_('IFNA(XLOOKUP(account,$Q$2:$Q,$R$2:$R),XLOOKUP(MAXIFS(\'Activities History\'!A2:A,\'Activities History\'!C2:C,account),\'Activities History\'!A2:A,\'Activities History\'!D2:D,""))'),
    taskReportPerAccount_('COUNTIFS(\'Activities History\'!C2:C,account,\'Activities History\'!F2:F,"ติ๊กเสร็จ")'),
    taskReportPerAccount_('COUNTIFS(\'Activities History\'!C2:C,account,\'Activities History\'!F2:F,"เอาติ๊กออก")'),
    taskReportPerAccount_('COUNTIF(\'Activities History\'!C2:C,account)'),
    taskReportPerAccount_('IF(COUNTIF(\'Activities History\'!C2:C,account)=0,"",XLOOKUP(MAXIFS(\'Activities History\'!A2:A,\'Activities History\'!C2:C,account),\'Activities History\'!A2:A,\'Activities History\'!B2:B,""))'),
  ]);
  sheet.getRange(9, 8).setFormula('=IF(A5=0,"",ARRAY_CONSTRAIN(CHOOSECOLS(SORT(FILTER(\'Activities History\'!A2:H,\'Activities History\'!A2:A<>""),1,FALSE),2,4,5,6,7),25,5))');
  sheet.getRange(9, 6, sheet.getMaxRows() - 8, 1).setNumberFormat(TASK_REPORT_DATE_FORMAT_);
  sheet.getRange(9, 8, sheet.getMaxRows() - 8, 1).setNumberFormat(TASK_REPORT_DATE_FORMAT_);
  sheet.hideColumns(17, 2);
  sheet.getRange(1, 17, 1, 2).setValues([['ชื่อผู้ใช้', 'ชื่อพนักงาน']]);
}

function initializeStaffTaskReport_(sheet, member) {
  const key = sheet.getRange(2, 2).getValue();
  const label = sheet.getRange(2, 1).getValue();
  if (key === member.username && label === 'ชื่อผู้ใช้') {
    const title = sheet.getRange(1, 1);
    const name = member.full_name || member.username;
    if (title.getValue() !== name) title.setValue(taskReportLiteral_(name));
    return;
  }
  if (key !== '' || (sheet.getLastRow() > 0 && label !== 'ชื่อผู้ใช้')) {
    throw new Error(`Tab ${member.username} already contains data outside the Hamhang UAT reporting layout.`);
  }

  sheet.getRange(2, 1).setValue('ชื่อผู้ใช้').setFontColor('#53636c');
  sheet.getRange(1, 1).setValue(taskReportLiteral_(member.full_name || member.username))
    .setFontSize(20).setFontWeight('bold');
  writeTaskReportLabels_(sheet, 4, 1, TASK_REPORT_COUNTS_);
  writeTaskReportFormulas_(sheet, 5, 1, [
    '=COUNTIF(\'Activities History\'!C2:C,$B$2)',
    '=COUNTIFS(\'Activities History\'!C2:C,$B$2,\'Activities History\'!F2:F,"ติ๊กเสร็จ")',
    '=COUNTIFS(\'Activities History\'!C2:C,$B$2,\'Activities History\'!F2:F,"เอาติ๊กออก")',
    '=IF(A5=0,"",XLOOKUP(MAXIFS(\'Activities History\'!A2:A,\'Activities History\'!C2:C,$B$2),\'Activities History\'!A2:A,\'Activities History\'!B2:B,""))',
  ]);
  sheet.getRange(5, 4).setNumberFormat(TASK_REPORT_DATE_FORMAT_);
  writeTaskReportLabels_(sheet, 7, 1, TASK_REPORT_HEADERS_);
  sheet.getRange(8, 1).setFormula('=IF(A5=0,"",SORT(FILTER(\'Activities History\'!A2:H,\'Activities History\'!C2:C=$B$2),1,FALSE))');
  sheet.getRange(8, 2, sheet.getMaxRows() - 7, 1).setNumberFormat(TASK_REPORT_DATE_FORMAT_);
  setTaskReportWidths_(sheet, TASK_REPORT_WIDTHS_);
  if (sheet.getMaxColumns() > 8) sheet.deleteColumns(9, sheet.getMaxColumns() - 8);
  sheet.setHiddenGridlines(true);
  sheet.setFrozenRows(7);
  sheet.getRange(2, 2).setValue(member.username);
}

function setTaskReportWidths_(sheet, widths) {
  widths.forEach((width, index) => sheet.setColumnWidth(index + 1, width));
}

function writeTaskReportLabels_(sheet, row, column, labels) {
  sheet.getRange(row, column, 1, labels.length).setValues([labels])
    .setBackground('#eef2f4').setFontColor('#25343d').setFontWeight('bold')
    .setVerticalAlignment('middle').setWrap(true);
}

function writeTaskReportFormulas_(sheet, row, column, formulas) {
  sheet.getRange(row, column, 1, formulas.length).setValues([formulas]);
}

function taskReportPerAccount_(calculation) {
  return `=IFNA(MAP(FILTER(A9:A,A9:A<>""),LAMBDA(account,${calculation})),"")`;
}

function taskReportLiteral_(value) {
  return /^[=']/.test(value) ? `'${value}` : value;
}

