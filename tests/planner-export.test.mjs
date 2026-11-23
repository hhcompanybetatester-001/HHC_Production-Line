import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

test('CSV exports six readable tables with Thai names, safe text and settings', async () => {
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
  assert.equal(Object.keys(tables).join(','), 'ช่องทาง,ประเภทคลิป,ข้อมูลรายวัน,งานอื่นๆ,ผู้รับผิดชอบ,ตั้งค่า');
  assert.match(plannerCsv(tables['ช่องทาง']), /"1","ช่องทดสอบ","YT","YouTube","ปิดใช้งาน"/);
  assert.match(plannerCsv(tables['ประเภทคลิป']), /"ชื่อ ""คลิป"""/);
  assert.match(plannerCsv(tables['ข้อมูลรายวัน']), /"ยังไม่มอบหมาย"/);
  assert.match(plannerCsv(tables['งานอื่นๆ']), /"'=1\+1".*"คนทดสอบ"/);
  assert.match(plannerCsv(tables['ผู้รับผิดชอบ']), /"1","คนทดสอบ"\r\n$/);
  assert.match(plannerCsv(tables['ตั้งค่า']), /"วันทำงานประจำ","อาทิตย์, จันทร์"/);
});

