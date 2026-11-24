import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInThisContext } from 'node:vm';
import { test } from 'node:test';
import { csvText, workbookBytes } from '../public/workflows.kpi-format.js';

const r={timezone:'Asia/Bangkok',starts_on:'2026-11-01',ends_on:'2026-11-24',rows:[
  {activity:'submitted',actor_name:' =HYPERLINK("fake")',work_elapsed_seconds:0,reviewer_wait_seconds:null,id_unsafe:'SECRET'}
]};
test('CSV allowlist, formula protection, distinguishes null from real zero',()=>{
  const csv=csvText(r);
  assert.ok(csv.startsWith('\ufeff'));
  const [h,row]=csv.slice(1).trimEnd().split('\r\n');
  assert.match(h,/period_timezone/);
  assert.match(row,/Asia\/Bangkok/);
  assert.match(row,/' =HYPERLINK/);
  const columns=h.split(',');
  const tail=row.slice(row.indexOf('=HYPERLINK'));
  assert.match(tail,/0,,/);
  assert.ok(columns.includes('reviewer_wait_seconds'));
  assert.doesNotMatch(csv,/SECRET|id_unsafe/);
});
test('vendored Excel workbook preserves string type rather than interpreting formulas',async()=>{
  const cjs={exports:{}};
  runInThisContext('(function(module,exports){'+await readFile(new URL('../public/vendor/exceljs-4.4.0.min.js',import.meta.url),'utf8')+'\n})')(cjs,cjs.exports);
  const excel=cjs.exports;
  const bytes=await workbookBytes(excel,r);
  const book=new excel.Workbook();
  await book.xlsx.load(bytes);
  const sheet=book.getWorksheet('KPI Activity');
  const headers=sheet.getRow(1).values;
  assert.equal(sheet.getRow(2).getCell(headers.indexOf('actor_name')).value,' =HYPERLINK("fake")');
  assert.equal(sheet.getRow(2).getCell(headers.indexOf('work_elapsed_seconds')).value,0);
  assert.equal(sheet.getRow(2).getCell(headers.indexOf('reviewer_wait_seconds')).value,null);
  assert.ok(book.getWorksheet('Read me'));
});
