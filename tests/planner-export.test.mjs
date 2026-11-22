import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

test('CSV exports all six original tables with escaped Thai text, metrics and editor overrides', async () => {
  const source = await readFile(new URL('../public/planner-export.js', import.meta.url), 'utf8');
  const { plannerExportTables, plannerCsv } = runInNewContext(
    source + '\n;({ plannerExportTables, plannerCsv })',
  );
  const tables = plannerExportTables({
    ch: [{ id: 'yt', n: 'ช่องทดสอบ', s: 'YT', c: '#ff0000', on: 0, p: 'YouTube' }],
    t: [{ id: 'one', n: 'ชื่อ "คลิป"', c: '#222', st: 'วางแผน', chs: ['yt'], d: [0], dt: [], eh: 0 }],
    o: [{ tid: 'one', k: '2026-11-15', n: 2, note: 'ทดสอบ\nแถวใหม่', v: 0, sc: 0, ed: [], edx: 1, vp: { yt: 0 } }],
    w: [{ id: 'work', n: '=1+1', a: ['staff'], h: 1.5 }],
    pp: [{ id: 'staff', n: 'คนทดสอบ', c: '#222' }],
    st: [{ n: 'วางแผน', c: '#222' }],
    cfg: { wd: [0, 1] },
  });
  assert.equal(Object.keys(tables).join(','), 'ช่อง,คลิป,รายวัน,งาน,คน,ตั้งค่า');
  assert.match(plannerCsv(tables['ช่อง']), /"yt","ช่องทดสอบ","YT","#ff0000","0","YouTube"/);
  assert.match(plannerCsv(tables['คลิป']), /"ชื่อ ""คลิป""".*,"0",""\r\n$/);
  assert.match(plannerCsv(tables['รายวัน']), /"ทดสอบ\nแถวใหม่","0","0","0","","2","","\{""yt"":0\}","\*"/);
  assert.match(plannerCsv(tables['งาน']), /"'=1\+1".*,"staff","1\.5",""\r\n$/);
  assert.match(plannerCsv(tables['คน']), /"staff","คนทดสอบ","#222"\r\n$/);
  assert.match(plannerCsv(tables['ตั้งค่า']), /"cfg","\{""wd"":\[0,1\]\}"/);
});

