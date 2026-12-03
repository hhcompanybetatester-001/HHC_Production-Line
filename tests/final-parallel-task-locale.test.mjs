import {test} from 'node:test';
import assert from 'node:assert/strict';
import {locale} from '../public/locale.js';
import {inputRevisionTitle,mountTask} from '../public/workflow-task-inline.js';

class Node {
  constructor(tag){this.tag=tag;this.children=[];this.listeners={};this.isConnected=true;this.value='';this.files=[];this.disabled=false;this.firstChild=null;}
  set textContent(value){this.firstChild={nodeValue:String(value)};this.children=[];}
  get textContent(){return (this.firstChild?.nodeValue??'')+this.children.map(x=>x.textContent).join('');}
  append(...nodes){this.children.push(...nodes);} replaceChildren(...nodes){this.children=nodes;this.firstChild=null;}
  addEventListener(name,fn){this.listeners[name]=fn;}setAttribute(){}removeAttribute(){}
  all(){return [this,...this.children.flatMap(x=>x.all())];}get elements(){return this.all().filter(x=>['input','textarea','button'].includes(x.tag));}
}
const project='00000000-0000-4000-8000-000000000011',stage='00000000-0000-4000-8000-000000000012',actor='00000000-0000-4000-8000-000000000013',round='00000000-0000-4000-8000-000000000014',slot='00000000-0000-4000-8000-000000000015',rev='00000000-0000-4000-8000-000000000016';

test('direct handoff label follows language and preserves the stage title',()=>{
  locale.setLanguage('th');assert.equal(inputRevisionTitle({completionMode:'submit',title:'ต้นฉบับ'}),'ฉบับส่งตรง: ต้นฉบับ');
  locale.setLanguage('en');assert.equal(inputRevisionTitle({completionMode:'submit',title:'ต้นฉบับ'}),'Direct handoff: ต้นฉบับ');
  locale.setLanguage('th');
});

test('worker and reviewer controls translate without replacing or trimming entered content',async t=>{
  const oldDoc=globalThis.document,oldWin=globalThis.window;
  globalThis.document={documentElement:{dataset:{}},createElement:tag=>new Node(tag)};
  let detail,captured;
  globalThis.window={sessionStorage:{},uatRequest:async(path,method,data)=>{
    if(path.includes('stage-draft'))return {version:0};
    if(path.endsWith('/commands')){captured=data;return detail;}
    return detail;
  }};
  t.after(()=>{locale.setLanguage('th');globalThis.document=oldDoc;globalThis.window=oldWin;});
  const plan={stages:[{id:stage,submission_kind:'text'}]};
  detail={id:project,version:1,status:'active',plan,runtime:{current_index:0,stages:[{id:stage,status:'assigned',rounds:[],submissions:[]}]},capabilities:{submit:true}};
  locale.setLanguage('th');let panel=new Node('div');await mountTask(panel,{project_id:project,stage_id:stage,kind:'work'},{user_id:actor});
  let form=panel.all().find(x=>x.tag==='form'),body=form.all().find(x=>x.tag==='textarea'),send=form.all().find(x=>x.tag==='button'&&x.type==='submit');
  body.value='  ชื่อและเนื้อหาต้นฉบับ  ';locale.setLanguage('en');
  assert.equal(send.textContent,'Submit work');assert.equal(body.value,'  ชื่อและเนื้อหาต้นฉบับ  ');
  await form.listeners.submit({preventDefault(){},submitter:send});assert.equal(captured.payload.body,'  ชื่อและเนื้อหาต้นฉบับ  ');
  detail={id:project,version:2,status:'active',plan,runtime:{current_index:0,stages:[{id:stage,status:'review',
    rounds:[{id:round,revision_id:rev,status:'pending',slots:[{id:slot,reviewer_id:actor,status:'pending'}]}],submissions:[{id:rev,revision:1,body:'原文'}]}]},capabilities:{review:true}};
  panel=new Node('div');await mountTask(panel,{project_id:project,stage_id:stage,kind:'review'},{user_id:actor});
  form=panel.all().find(x=>x.tag==='form');const reason=form.all().find(x=>x.tag==='textarea'),ret=form.all().find(x=>x.tag==='button'&&x.value==='return');
  assert.equal(ret.textContent,'Return for revision');reason.value='  ขอแก้  ';locale.setLanguage('th');
  assert.equal(ret.textContent,'ส่งกลับแก้ไข');assert.equal(reason.value,'  ขอแก้  ');
  await form.listeners.submit({preventDefault(){},submitter:ret});assert.equal(captured.payload.reason,'  ขอแก้  ');
});
