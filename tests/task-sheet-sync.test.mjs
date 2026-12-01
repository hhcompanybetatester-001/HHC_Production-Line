import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';

const layout = await readFile(new URL('../tools/task-sheet-layout.gs', import.meta.url), 'utf8');
const sync = await readFile(new URL('../tools/task-sheet-sync.gs', import.meta.url), 'utf8');

test('Sheets sync appends each check and uncheck once, then resumes from the last committed sequence', () => {
  const staff = [{ username: 'team-uat', full_name: 'ทีมงาน UAT' }];
  const events = [true, false].map((checked, index) => ({
    seq: String(index + 1),
    occurred_at: '2026-11-15T12:00:0' + index + 'Z',
    username: 'team-uat',
    full_name: 'ทีมงาน UAT',
    task_title: '=Task name',
    checked,
    source: 'general',
    task_id: 'task:fixture',
  }));
  const token = 'a'.repeat(64);
  const cursors = [];
  const rows = [['history header']];
  const history = {
    getMaxRows: () => 100,
    getLastRow: () => rows.length,
    getRange(row, column, count) {
      return {
        getValue: () => rows[row - 1][column - 1],
        setValues(values) {
          assert.equal(row, rows.length + 1);
          assert.equal(column, 1);
          assert.equal(count, values.length);
          rows.push(...values);
        },
        setNumberFormat: () => {},
      };
    },
  };
  const book = {
    getId: () => '1zPwKax42yNGGIVP7SdxaUaodB_2nLo62DgbiFlIQ6fg',
    getSheetByName: name => name === 'Activities History' ? history : null,
  };
  const context = vm.createContext({
    Date,
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock: () => {} }) },
    SpreadsheetApp: { getActiveSpreadsheet: () => book, flush: () => {} },
    PropertiesService: { getScriptProperties: () => ({ getProperty: () => token }) },
    UrlFetchApp: {
      fetch(url, options) {
        assert.equal(new URL(url).pathname, '/api/internal/task-sheet');
        assert.equal(options.headers.Authorization, 'Bearer ' + token);
        const afterEvent = JSON.parse(options.payload).after_event;
        cursors.push(afterEvent);
        return {
          getResponseCode: () => 200,
          getContentText: () => JSON.stringify({ staff, events: events.filter(event => Number(event.seq) > afterEvent) }),
        };
      },
    },
  });
  vm.runInContext(layout + '\n' + sync + '\nensureStaffReports_ = () => {};', context);
  vm.runInContext('syncMyTaskSheet(); syncMyTaskSheet();', context);
  assert.deepEqual(cursors, [0, 2]);
  assert.equal(rows.length, 3);
  assert.equal(rows[1][4], "'=Task name");
  assert.equal(rows[1][5], 'ติ๊กเสร็จ');
  assert.equal(rows[2][5], 'เอาติ๊กออก');
  assert.equal(rows[2][1].toISOString(), events[1].occurred_at.replace('Z', '.000Z'));
});

