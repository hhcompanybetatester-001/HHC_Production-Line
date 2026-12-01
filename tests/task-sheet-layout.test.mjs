import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';

class Sheet {
  constructor(name) {
    this.name = name;
    this.cells = new Map();
    this.rows = 1000;
  }

  getRange(row, column, height = 1, width = 1) {
    const range = {
      getValues: () => Array.from({ length: height }, (_, r) =>
        Array.from({ length: width }, (_, c) => this.cells.get(`${row + r},${column + c}`) ?? '')),
      setValues: (values) => {
        assert.equal(values.length, height);
        values.forEach((valuesRow, r) => {
          assert.equal(valuesRow.length, width);
          valuesRow.forEach((value, c) => this.cells.set(`${row + r},${column + c}`,
            typeof value === 'string' && value.startsWith("'") ? value.slice(1) : value));
        });
        return range;
      },
      clearContent: () => range.setValues(Array.from({ length: height }, () => Array(width).fill(''))),
      setFormula: (formula) => range.setValues([[formula]]),
      getValue: () => range.getValues()[0][0],
      setValue: (value) => range.setValues([[value]]),
    };
    for (const method of ['setBackground', 'setFontColor', 'setFontSize', 'setFontWeight', 'setNumberFormat',
      'setVerticalAlignment', 'setWrap']) range[method] = () => range;
    return range;
  }

  getLastRow() {
    return Math.max(0, ...Array.from(this.cells, ([key, value]) => value === '' ? 0 : Number(key.split(',')[0])));
  }

  getMaxRows() { return this.rows; }
  getMaxColumns() { return 26; }
  insertRowsAfter(_, count) { this.rows += count; }
  getName() { return this.name; }
  setName(name) { this.name = name; return this; }
  setColumnWidth() {}
  deleteColumns() {}
  hideColumns() {}
  setFrozenRows() {}
  setHiddenGridlines() {}
}

function workbook() {
  const tabs = [new Sheet('ชีต1')];
  return {
    getSheets: () => [...tabs],
    getSheetByName: (name) => tabs.find((tab) => tab.name.toLowerCase() === name.toLowerCase()) ?? null,
    getSpreadsheetTimeZone() { return this.timeZone; },
    setSpreadsheetTimeZone(timeZone) { this.timeZone = timeZone; },
    insertSheet(name) { const tab = new Sheet(name); tabs.push(tab); return tab; },
  };
}

function layout() {
  const runtime = createContext({});
  try {
    runInContext(readFileSync(new URL('../tools/task-sheet-layout.gs', import.meta.url), 'utf8'), runtime);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return runtime;
}

test('initializes the reporting workbook and keeps its history intact when staff changes', () => {
  const book = workbook();
  const staff = [{ username: 'ben-uat', full_name: 'เบญ' }, { username: 'do-uat', full_name: 'โด้' }];
  const { prepareTaskSheets_, ensureStaffReports_ } = layout();
  assert.equal(typeof prepareTaskSheets_, 'function', 'The bound script needs to provide the layout entry point');
  const history = prepareTaskSheets_(book, staff);
  assert.equal(history, book.getSheetByName('Activities History'));
  assert.deepEqual(book.getSheets().map((tab) => tab.name), ['Dashboard', 'Activities History', 'ben-uat', 'do-uat']);
  assert.equal(book.timeZone, 'Asia/Bangkok');
  assert.deepEqual(history.getRange(1, 1, 1, 8).getValues()[0], [
    'ลำดับเหตุการณ์', 'วันเวลา (เวลาไทย)', 'ชื่อผู้ใช้', 'ชื่อพนักงาน', 'ชื่องาน', 'การเปลี่ยนแปลง', 'แหล่งที่มา', 'รหัสงาน',
  ]);
  const event = [7, 46341.5, 'ben-uat', 'เบญ', 'เตรียมอุปกรณ์', 'ติ๊กเสร็จ', 'team', 'task-1'];
  history.getRange(2, 1, 1, 8).setValues([event]);
  const ben = book.getSheetByName('ben-uat');
  assert.match(ben.getRange(8, 1).getValue(), /FILTER\('Activities History'!A2:H,'Activities History'!C2:C=\$B\$2\)/);

  ensureStaffReports_(book, [...staff.slice(0, 1), { username: 'yai-uat', full_name: '=ใหญ่' }]);
  assert.equal(book.getSheetByName('ben-uat'), ben);
  assert.equal(book.getSheetByName('yai-uat').getRange(2, 2).getValue(), 'yai-uat');
  assert.equal(book.getSheetByName('yai-uat').getRange(1, 1).getValue(), '=ใหญ่');
  assert.deepEqual(history.getRange(2, 1, 1, 8).getValues()[0], event);
  assert.match(book.getSheetByName('Dashboard').getRange(9, 1).getValue(), /'Activities History'!C2:C/);
});

