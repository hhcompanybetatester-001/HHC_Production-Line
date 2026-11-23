import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';

const html=await readFile(new URL('../public/planner.html',import.meta.url),'utf8');
const functions=html.slice(html.indexOf('function wpplR('),html.indexOf('const dayAt='))+'\n'+
 html.slice(html.indexOf('function saveTW('),html.indexOf('function tmDay('));
function form(kind){
 const dialog={inert:false},inputs=new Map();
 const node=id=>{if(!inputs.has(id))inputs.set(id,{id,value:'',checked:false,disabled:false,dataset:{},isConnected:true,textContent:'',closest:()=>dialog,append(){}});return inputs.get(id);};
 for(const id of ['wn','twn'])node(id).value='New project';
 for(const id of ['wst','wen','tws','twe'])node(id).value='2026-11-18';node('wc').value='#65468c';
 const ctx={S:{w:[]},ready:true,plannerLoading:false,ROLE:'admin',PERSON:'person',planError:null,loadedPlannerRange:['2026-11-01','2026-12-12'],
  $:node,uid:()=> 'work-'+(++ctx.ids),ids:0,closed:0,canEditPlannerWork:()=>true,wCol:()=>'#65468c',plannerSaveFailureLabel:()=>'ยังยืนยันการบันทึกไม่ได้',
  document:{querySelectorAll:()=>[{value:'person'}]},alert:message=>{throw new Error(message);},closeM(){ctx.closed++;},rv(){},showPlannerStatus(_status,message){ctx.notice=message;},appendPlannerSignIn(){},
  sv:async()=>true};
 const api=runInNewContext(functions+'\n;({saveW,saveTW})',ctx);
 return {ctx,node,dialog,save:()=>kind==='work'?api.saveW(''):api.saveTW('person'),button:node(kind==='work'?'work-save':'team-work-save')};
}
for(const kind of ['work','team']){
 test(kind+' form remains open and prevents duplicate submission until save acknowledgement',async()=>{
  const {ctx,save,button,dialog}=form(kind);let finish;ctx.sv=()=>new Promise(resolve=>{finish=resolve;});
  const pending=save();assert.equal(ctx.closed,0);assert.equal(button.disabled,true);assert.equal(dialog.inert,true);
  save();assert.equal(ctx.S.w.length,1);finish(true);assert.equal(await pending,true);assert.equal(ctx.closed,1);assert.equal(button.disabled,false);
 });
 test(kind+' failed save retains fields and retries the same Work ID',async()=>{
  const {ctx,save,node}=form(kind);ctx.sv=async()=>{ctx.planError=Object.assign(new Error('Network unavailable'),{status:502});return false;};
  assert.equal(await save(),false);assert.equal(ctx.closed,0);assert.equal(ctx.S.w.length,1);const id=ctx.S.w[0].id;
  assert.equal(node(kind==='work'?'wn':'twn').value,'New project');assert.match(node('work-save-feedback').textContent,/ยืนยัน/);
  ctx.sv=async()=>true;assert.equal(await save(),true);assert.equal(ctx.S.w.length,1);assert.equal(ctx.S.w[0].id,id);
 });
}
test('acknowledged work outside the loaded range explains visibility without deleting it',async()=>{
 const {ctx,save}=form('work');ctx.loadedPlannerRange=['2026-12-01','2027-01-11'];await save();
 assert.equal(ctx.S.w.length,1);assert.match(ctx.notice,/นอกช่วง/);
});

test('saving a different Work does not silently retry a previously failed closed Work',async()=>{
 const {ctx,save,node,button}=form('work');ctx.sv=async()=>{ctx.planError=Object.assign(new Error('Offline'),{status:502});return false;};await save();
 ctx.closeM();button.dataset={};node('wn').value='Different Work';let writes=0;ctx.sv=async()=>{writes++;return true;};
 assert.equal(await save(),false);assert.equal(writes,0);assert.equal(ctx.S.w.length,2);assert.match(button.textContent,/ค้างทั้งหมด/);
 assert.equal(await save(),true);assert.equal(writes,1);assert.equal(ctx.S.w.length,2);
});
