import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import ExcelJS from 'exceljs';
const source = await readFile(new URL('../public/planner-export.js',import.meta.url),'utf8');
const methods = runInNewContext(source+'\n;({plannerExportTables,plannerCsv,workbook:typeof plannerWorkbook === "function" ? plannerWorkbook : null})',{Date,Intl,Map,Set});
const context = {
  channels:[{id:'c1',n:'ช่องหลัก',s:'TikTok'},{id:'c2',n:'ช่องรอง',s:'YouTube'}],
  people:[{id:'p1',n:'สมชาย'},{id:'p2',n:'สมหญิง'}],
  templates:[{id:'t1',n:'คลิปทดสอบ',st:'กำลังตัด',chs:['c1'],ded:['p1'],eh:2,note:'บรีฟต้นฉบับ'}]
};
const row = (table, values) => Object.fromEntries(table[0].map((key,index)=>[key,values[index]]));

test('readable clip export resolves names, schedules and flags without technical columns',()=>{
  const tables=methods.plannerExportTables({t:[{id:'t1',n:'คลิปทดสอบ',st:'วางแผน',c:'#abcdef',chs:['c1','c2'],ded:['p1'],f:'w',d:[0,1],dt:['2026-11-24'],from:'2026-11-01',to:'2026-11-30',done:0,eh:0,note:'รายละเอียด\nสองบรรทัด'}]},context);
  const table=tables['ประเภทคลิป']; assert(table,'readable clip table');
  const record=row(table,table[1]);
  assert.equal(record['ช่องทางเผยแพร่'],'ช่องหลัก, ช่องรอง');
  assert.equal(record['ผู้รับผิดชอบ'],'สมชาย');
  assert.match(record['ตารางการลง'],/อาทิตย์.*จันทร์/);
  assert.equal(record['สถานะแคมเปญ'],'กำลังดำเนินการ');
  assert.equal(record['เวลาตัด (ชม.)'],0);
  assert.equal(record['เริ่มแคมเปญ'].toISOString(),'2026-11-01T00:00:00.000Z');
  assert(!table[0].some(header=>/\bid\b|สี|w\/m/.test(header)));
  const csv=methods.plannerCsv(table);
  assert(csv.includes('01/11/2026')); assert(!csv.includes('c1')); assert(!csv.includes('#abcdef'));
});

test('daily reports apply source defaults, explicit clears and per-channel metrics while preserving zero',()=>{
  const tables=methods.plannerExportTables({o:[
    {tid:'t1',k:'2026-11-23',n:1,ed:[],edx:0,st:'',ch:null,vm:'p',vp:{c1:0,c2:12},v:99,sc:0},
    {tid:'t1',k:'2026-11-24',n:2,ed:[],edx:1,ch:['c2'],oeh:0,v:0,skip:1}
  ]},context);
  const table=tables['ข้อมูลรายวัน']; assert(table);
  const first=row(table,table[1]),second=row(table,table[2]);
  assert.equal(first['ประเภทคลิป'],'คลิปทดสอบ'); assert.equal(first['ผู้รับผิดชอบ'],'สมชาย');
  assert.equal(first['สถานะ'],'กำลังตัด'); assert.equal(first['ยอดวิวรวม'],12); assert.equal(first['คะแนน'],0);
  assert.match(first['ยอดวิวแยกช่องทาง'],/ช่องหลัก: 0.*\nช่องรอง: 12/);
  assert.equal(second['ผู้รับผิดชอบ'],'ยังไม่มอบหมาย'); assert.equal(second['ช่องทางเผยแพร่'],'ช่องรอง');
  assert.equal(second['เวลาตัด (ชม.)'],0); assert.equal(second['ยอดวิวรวม'],0); assert.equal(second['การลงงาน'],'งดลง');
});

test('missing directory names are labelled rather than silently dropped and CSV remains formula safe',()=>{
  const table=methods.plannerExportTables({w:[{id:'w1',n:'=1+1',a:['missing'],h:0,note:'"quoted", ไทย\nบรรทัดใหม่'}]},context)['งานอื่นๆ'];
  assert(table); const record=row(table,table[1]);
  assert.match(record['ผู้รับผิดชอบ'],/ไม่พบชื่อ.*missing/);
  const csv=methods.plannerCsv(table);
  assert(csv.includes('"\'=1+1"')); assert(csv.includes('""quoted"", ไทย\nบรรทัดใหม่'));
});

test('monthly mode does not revive hidden weekly selections when monthly days are empty',()=>{
  const table=methods.plannerExportTables({t:[{id:'monthly',n:'Monthly',f:'m',md:[],d:[1],dt:[]},{id:'dated',n:'Dated',f:'m',md:[],d:[1],dt:['2026-11-23']}]},context)['ประเภทคลิป'];
  assert.equal(row(table,table[1])['ตารางการลง'],'ยังไม่กำหนด');
  assert.equal(row(table,table[2])['ตารางการลง'],'ตามวันที่กำหนด');
});

test('legacy per-channel mode without a breakdown preserves the recorded total and zero',()=>{
  const table=methods.plannerExportTables({o:[{tid:'t1',k:'2026-11-23',vm:'p',vp:null,v:42},{tid:'t1',k:'2026-11-24',vm:'p',v:0},{tid:'t1',k:'2026-11-25',vm:'p',vp:{},v:42}]},context)['ข้อมูลรายวัน'];
  assert.equal(row(table,table[1])['ยอดวิวรวม'],42);
  assert.equal(row(table,table[2])['ยอดวิวรวม'],0);
  assert.equal(row(table,table[3])['ยอดวิวรวม'],'');
});

test('empty Excel values are true blank cells rather than empty shared strings',()=>{
  assert(methods.workbook);
  const book=methods.workbook('Blank',[['ลำดับ','รายละเอียด','วันที่'],[1,'',null]],{},ExcelJS);
  assert.equal(book.worksheets[0].getCell('B5').value,null);
});

test('Excel report has readable widths, true dates/numbers, wrapped text, filters and frozen headings',async()=>{
  assert(methods.workbook,'Excel report builder');
  const table=[['ลำดับ','ประเภทคลิป','เริ่มแคมเปญ','เวลาตัด (ชม.)','รายละเอียด'],[1,'=1+1',new Date('2026-11-23T00:00:00Z'),0,'ข้อความไทย\nสองบรรทัด']];
  const workbook=methods.workbook('ประเภทคลิป',table,{from:'2026-11-01',to:'2026-11-30',exportedAt:new Date('2026-11-23T01:00:00Z')},ExcelJS);
  const loaded=new ExcelJS.Workbook(); await loaded.xlsx.load(await workbook.xlsx.writeBuffer());
  const sheet=loaded.worksheets[0];
  assert.equal(sheet.getCell('B5').value,'=1+1'); assert.equal(sheet.getCell('B5').type,ExcelJS.ValueType.String);
  assert.equal(sheet.getCell('C5').value.toISOString(),'2026-11-23T00:00:00.000Z');
  assert.equal(sheet.getCell('C5').numFmt,'dd/mm/yyyy'); assert.equal(sheet.getCell('D5').value,0);
  assert(sheet.getColumn(2).width>=24); assert(sheet.getColumn(5).width>=36);
  assert.equal(sheet.getCell('E5').alignment.wrapText,true);
  assert.equal(sheet.views[0].state,'frozen'); assert.equal(sheet.views[0].ySplit,4);
  assert(sheet.autoFilter); assert(sheet.getRow(5).height>=30);
  assert(sheet.getCell('A2').value.includes('01/11/2026'));
});
