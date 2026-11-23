import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';

const source=await readFile(new URL('../public/planner-connection.js',import.meta.url),'utf8');
const copy=value=>JSON.parse(JSON.stringify(value));
const work={id:'existing',n:'Existing work',g:'Shoot',c:'#65468c',s:'2026-11-18',e:'2026-11-18',h:2,a:['person'],note:'',done:0};
const snapshot=()=>({version:1,export_tables:['w'],planner_tabs:['w'],can_restore:false,directory:{people:[{id:'person',n:'Editor'}],assignable_ids:['person'],groups:[]},state:{t:[],o:[],w:[copy(work)],pp:[],ch:[],st:[],cfg:{}}});
function harness(){
 const nodes=new Map(),node=id=>{if(!nodes.has(id))nodes.set(id,{id,hidden:false,textContent:'',dataset:{},style:{},value:'',classList:{contains:name=>id==='mod'&&name==='hid'},closest:()=>node('header'),append(){},addEventListener(){}});return nodes.get(id);};
 const ctx={ready:true,view:'w',ROLE:'admin',PERSON:'person',EDP:'person',PF:[],SEL:[],ASG:false,SD:null,SDRAG:false,WS:null,EHD:null,RHD:null,MVD:null,S:null,URLSearchParams,structuredClone,console,AbortController,setTimeout,clearTimeout,
  events:new Map(),window:{addEventListener(name,fn){ctx.events.set(name,fn);},startAutoRefresh(){return {stop(){}}}},document:{hidden:false,activeElement:null,querySelectorAll:()=>[{dataset:{plannerTab:'w'}}],querySelector:()=>node('header'),createElement:()=>({style:{},addEventListener(){}}),addEventListener(){}},location:{search:'',reload(){ctx.reloads=(ctx.reloads||0)+1;},replace:path=>{ctx.redirected=path;}},$:node,norm(){},rv(){},applyRole(){},mode(){},confirm:()=>true,
  uatRequest:async()=>copy(ctx.result),result:snapshot()};
 const api=runInNewContext(source+'\n;({read:readPlannerWindow,save:sv,verify:verifySync,recover:recoverLastClip,refresh:refreshPlannerAutomatically,retry:resumeSave,onError:plannerAutoRefreshError,pending:()=>savePending,state:()=>S,version:()=>planVersion})',ctx);
 return {ctx,api,node};
}

test('a manual read overlapping a Work save cannot turn the saved Work into a removal on the next edit',async()=>{
 const {ctx,api}=harness();await api.read('w',['2026-11-01','2026-12-12']);
 let resolveRead,resolveWrite;const writes=[];
 ctx.uatRequest=(_path,method,payload)=>method==='PUT'?(writes.push(copy(payload)),new Promise(resolve=>{resolveWrite=resolve;})):new Promise(resolve=>{resolveRead=resolve;});
 const loading=api.read('w',['2026-11-01','2026-12-12']);
 const added={...copy(work),id:'new-work',n:'New project'};ctx.S.w.push(added);api.save();
 resolveRead(snapshot());await loading;resolveWrite({version:2});await new Promise(resolve=>setImmediate(resolve));
 // The server accepted new-work. A later unrelated edit must never remove it.
 ctx.S.w.find(w=>w.id==='existing').note='Unrelated note';api.save();
 assert.equal(writes.length,2);assert.deepEqual(writes[1].changes.w.remove,[]);
 assert(api.state().w.some(w=>w.id==='new-work'));
 resolveWrite({version:3});
});

test('manual reads completing out of order retain the newest requested window',async()=>{
 const {ctx,api}=harness();await api.read('w',['2026-11-01','2026-12-12']);
 const reads=[];ctx.uatRequest=()=>new Promise(resolve=>reads.push(resolve));
 const first=api.read('w',['2026-10-01','2026-11-11']);const second=api.read('w',['2026-12-01','2027-01-11']);
 const latest=snapshot();latest.version=3;latest.state.w[0].n='Newest window';reads[1](latest);await second;
 const stale=snapshot();stale.version=2;stale.state.w[0].n='Stale window';reads[0](stale);await first;
 assert.equal(api.state().w[0].n,'Newest window');assert.equal(api.version(),3);
});

test('a pending Work is preserved when an older manual read fails with an expired session',async()=>{
 const {ctx,api}=harness();await api.read('w',['2026-11-01','2026-12-12']);
 let fail;ctx.uatRequest=(_path,method)=>method==='PUT'?Promise.reject(Object.assign(new Error('Network unavailable'),{status:502})):new Promise((_resolve,reject)=>{fail=reject;});
 const read=api.read('w',['2026-11-01','2026-12-12']);ctx.S.w.push({...copy(work),id:'pending'});api.save();await new Promise(resolve=>setImmediate(resolve));
 fail(Object.assign(new Error('Expired session'),{status:401}));
 assert.equal(await read,false);assert.equal(api.pending(),true);assert(api.state().w.some(w=>w.id==='pending'));
});

test('Work saving resolves only after a valid server acknowledgement',async()=>{
 const {ctx,api,node}=harness();await api.read('w',['2026-11-01','2026-12-12']);
 let finish;ctx.uatRequest=()=>new Promise(resolve=>{finish=resolve;});ctx.S.w.push({...copy(work),id:'acknowledged'});
 const saving=api.save();assert(saving&&typeof saving.then==='function');
 assert.match(node('savest').textContent,/กำลังบันทึก/);finish({version:2});assert.equal(await saving,true);
 assert.equal(api.pending(),false);assert.match(node('savest').textContent,/บันทึกแล้ว/);
});

for(const response of [{}, {version:1}, {version:3}, {version:'2'}])test('invalid save acknowledgement retains pending Work: '+JSON.stringify(response),async()=>{
 const {ctx,api,node}=harness();await api.read('w',['2026-11-01','2026-12-12']);
 ctx.uatRequest=async()=>response;ctx.S.w.push({...copy(work),id:'unconfirmed'});api.save();await new Promise(resolve=>setImmediate(resolve));
 assert.equal(api.pending(),true);assert.equal(api.version(),1);assert(api.state().w.some(w=>w.id==='unconfirmed'));
 assert.doesNotMatch(node('savest').textContent,/^บันทึกแล้ว/);
});

test('a conflict is identified explicitly and preserves the pending Work',async()=>{
 const {ctx,api,node}=harness();await api.read('w',['2026-11-01','2026-12-12']);
 ctx.uatRequest=async()=>{throw Object.assign(new Error('Another user saved'),{status:409,code:'planner_conflict'});};
 ctx.S.w.push({...copy(work),id:'conflicted'});api.save();await new Promise(resolve=>setImmediate(resolve));
 assert.equal(api.pending(),true);assert(api.state().w.some(w=>w.id==='conflicted'));assert.match(node('savest').textContent,/ขัดแย้ง/);
 // A browser/proxy can replay PUT after a committed response is lost, returning 409 first.
 assert.match(node('savest').textContent,/ยืนยัน/);assert.doesNotMatch(node('savest').textContent,/ยังไม่ได้บันทึก/);
});

test('expired-session notifications cannot redirect away a pending Work',async()=>{
 const {ctx,api}=harness();await api.read('w',['2026-11-01','2026-12-12']);
 ctx.uatRequest=async()=>{throw Object.assign(new Error('Expired'),{status:401});};ctx.S.w.push({...copy(work),id:'unsaved'});api.save();await new Promise(resolve=>setImmediate(resolve));
 api.onError({status:401});assert.equal(ctx.redirected,undefined);assert.equal(api.pending(),true);assert(api.state().w.some(w=>w.id==='unsaved'));
});

test('a user-confirmed discard can load the latest plan after a conflict',async()=>{
 const {ctx,api}=harness();await api.read('w',['2026-11-01','2026-12-12']);
 ctx.uatRequest=async()=>{throw Object.assign(new Error('Conflict'),{status:409});};ctx.S.w.push({...copy(work),id:'discard'});await api.save();
 const latest=snapshot();latest.version=2;ctx.uatRequest=async path=>path==='/me'?{planner_role:'admin',system_role:'user',planner_person_id:'person',planner_tabs:['w']}:latest;
 ctx.ymd=d=>d.toISOString().slice(0,10);ctx.mo=new Date('2026-11-18T00:00:00Z');ctx.addD=(day,n)=>{const date=new Date(day);date.setUTCDate(date.getUTCDate()+n);return date.toISOString().slice(0,10);};
 await api.verify();assert.equal(api.version(),2);assert.equal(api.pending(),false);assert(!api.state().w.some(w=>w.id==='discard'));
});

test('a regressive manual snapshot cannot lower the acknowledged version',async()=>{
 const {ctx,api}=harness();await api.read('w',['2026-11-01','2026-12-12']);ctx.result.version=0;
 assert.equal(await api.read('w',['2026-11-01','2026-12-12']),false);assert.equal(api.version(),1);
});

test('save retries retain the original Work identity after a network failure',async()=>{
 const {ctx,api}=harness();await api.read('w',['2026-11-01','2026-12-12']);const writes=[];let attempts=0;
 ctx.uatRequest=async(_path,_method,payload)=>{writes.push(copy(payload));if(!attempts++)throw Object.assign(new Error('Offline'),{status:502});return {version:2};};
 ctx.S.w.push({...copy(work),id:'stable-id'});assert.equal(await api.save(),false);assert.equal(api.pending(),true);assert.equal(await api.retry(),true);
 assert.deepEqual(writes[0],writes[1]);assert.equal(api.state().w.filter(w=>w.id==='stable-id').length,1);assert.equal(api.pending(),false);
});

test('returning through the browser cache cannot silently reload away a failed Work save',async()=>{
 const {ctx,api}=harness();await api.read('w',['2026-11-01','2026-12-12']);ctx.uatRequest=async()=>{throw Object.assign(new Error('Offline'),{status:502});};
 ctx.S.w.push({...copy(work),id:'browser-cache-draft'});await api.save();ctx.events.get('pageshow')({persisted:true});
 assert.equal(ctx.reloads||0,0);assert(api.state().w.some(w=>w.id==='browser-cache-draft'));assert.equal(api.pending(),true);
});

test('returning through the browser cache preserves typed Work fields before their first Save',async()=>{
 const {ctx,api,node}=harness();await api.read('w',['2026-11-01','2026-12-12']);node('mod').classList.contains=()=>false;node('wn').value='Typed unsent Work';
 ctx.events.get('pageshow')({persisted:true});assert.equal(ctx.reloads||0,0);assert.equal(node('wn').value,'Typed unsent Work');
});

for(const [name,damage]of [
 ['missing export tables',value=>{delete value.export_tables;}],
 ['malformed directory',value=>{value.directory.people=[null];}],
 ['null Work row',value=>{value.state.w=[null];}],
 ['array configuration',value=>{value.state.cfg=[];}],
])test('failed explicit discard is atomic with '+name,async()=>{
 const {ctx,api}=harness();await api.read('w',['2026-11-01','2026-12-12']);ctx.uatRequest=async()=>{throw Object.assign(new Error('Conflict'),{status:409});};ctx.S.w.push({...copy(work),id:'keep-draft'});await api.save();
 const before=api.state(),bad=snapshot();bad.version=2;damage(bad);ctx.uatRequest=async()=>bad;
 await assert.rejects(api.read('w',['2026-11-01','2026-12-12'],{discardPending:true}));
 assert.equal(api.state(),before);assert(api.state().w.some(w=>w.id==='keep-draft'));assert.equal(api.version(),1);assert.equal(api.pending(),true);
});

test('a committed Work with a lost response stays unconfirmed through a conflict retry without duplication',async()=>{
 const {ctx,api,node}=harness();await api.read('w',['2026-11-01','2026-12-12']);const stored=[];let attempts=0;
 ctx.uatRequest=async(_path,_method,payload)=>{if(!attempts++){stored.push(copy(payload.changes.w.upsert[0]));throw new TypeError('Response lost after commit');}throw Object.assign(new Error('Conflict'),{status:409});};
 ctx.S.w.push({...copy(work),id:'committed-once'});assert.equal(await api.save(),false);assert.match(node('savest').textContent,/ยืนยัน/);assert.doesNotMatch(node('savest').textContent,/ยังไม่ได้บันทึก/);
 assert.equal(await api.retry(),false);assert.match(node('savest').textContent,/ขัดแย้ง/);assert.match(node('savest').textContent,/ยืนยัน/);assert.equal(stored.length,1);assert.equal(api.state().w.filter(w=>w.id==='committed-once').length,1);
});

test('a hanging Work save aborts within a bounded interval and retains an unconfirmed draft',async()=>{
 const {ctx,api,node}=harness();await api.read('w',['2026-11-01','2026-12-12']);let timeout,delay;
 ctx.setTimeout=(fn,ms)=>{timeout=fn;delay=ms;return 1;};ctx.clearTimeout=()=>{};
 ctx.uatRequest=(_path,_method,_payload,options)=>new Promise((_resolve,reject)=>{options?.signal?.addEventListener('abort',()=>reject(Object.assign(new Error('Aborted'),{name:'AbortError'})));});
 ctx.S.w.push({...copy(work),id:'timeout-draft'});const saving=api.save();assert.equal(typeof timeout,'function');assert(delay>0&&delay<=30000);timeout();
 assert.equal(await saving,false);assert(api.state().w.some(w=>w.id==='timeout-draft'));assert.equal(api.pending(),true);assert.match(node('savest').textContent,/ยืนยัน/);
});

test('clip recovery can read its committed result while holding its own busy guard',async()=>{
 const {ctx,api,node}=harness();await api.read('c',['2026-11-01','2026-12-12']);node('recoverClip').hidden=false;
 const latest=snapshot();latest.version=2;ctx.uatRequest=async(_path,method)=>method==='POST'?{version:2}:latest;
 ctx.ymd=d=>d.toISOString().slice(0,10);ctx.mo=new Date('2026-11-01T00:00:00Z');ctx.addD=(day,n)=>{const date=new Date(day);date.setUTCDate(date.getUTCDate()+n);return date.toISOString().slice(0,10);};
 await api.recover();assert.equal(api.version(),2);assert.equal(node('savest').textContent,'กู้คืนแล้ว');
});

test('clip recovery does not claim success when its confirmation read fails',async()=>{
 const {ctx,api,node}=harness();await api.read('c',['2026-11-01','2026-12-12']);node('recoverClip').hidden=false;
 ctx.uatRequest=async(_path,method)=>{if(method==='POST')return {version:2};throw Object.assign(new Error('Read failed'),{status:502});};
 ctx.ymd=d=>d.toISOString().slice(0,10);ctx.mo=new Date('2026-11-01T00:00:00Z');ctx.addD=(day,n)=>{const date=new Date(day);date.setUTCDate(date.getUTCDate()+n);return date.toISOString().slice(0,10);};
 await api.recover();assert.equal(api.version(),1);assert.equal(node('savest').textContent,'กู้คืนไม่สำเร็จ');
});
