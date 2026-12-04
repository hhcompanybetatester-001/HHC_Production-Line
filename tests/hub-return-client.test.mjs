import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';

const script=await readFile(new URL('../public/api.js',import.meta.url),'utf8');
const homeScript=await readFile(new URL('../public/home.js',import.meta.url),'utf8');
function fixture(payload,ok=true){
  const destinations=[],buttons=[{dataset:{},textContent:''}];
  const window={location:{replace:value=>destinations.push(value)},dispatchEvent(){},addEventListener(){},HamhangLocale:{text:key=>key==='authReturnHub'?'Return to Hub (does not sign out of Hub)':key}};
  const document={documentElement:{dataset:{},lang:'en'},querySelectorAll:()=>buttons};
  const fetch=async()=>({ok,status:ok?200:503,headers:new Headers(),json:async()=>payload});
  vm.runInNewContext(script,{window,document,fetch,Blob,Event,console});
  return {window,buttons,destinations};
}
test('logout navigates only to the fixed source return route or local root',async()=>{
  const hub=fixture({ok:true,returnTo:'/auth/sso/return'});await hub.window.uatLogout();assert.deepEqual(hub.destinations,['/auth/sso/return']);
  const local=fixture({ok:true});await local.window.uatLogout();assert.deepEqual(local.destinations,['/']);
  const unsafe=fixture({ok:true,returnTo:'https://evil.example'});await unsafe.window.uatLogout();assert.deepEqual(unsafe.destinations,['/']);
  const failed=fixture({error:'service_unavailable'},false);await assert.rejects(failed.window.uatLogout());assert.deepEqual(failed.destinations,[]);
});
test('Hub session labels the source action without claiming Hub logout',async()=>{
  const f=fixture({session_source:'hub'});await f.window.uatRequest('/me');assert.equal(f.buttons[0].dataset.i18n,'authReturnHub');assert.equal(f.buttons[0].textContent,'Return to Hub (does not sign out of Hub)');
});
test('Hub-only profile errors reach callers without trusting a redirect URL',async()=>{
  const f=fixture({error:'sign_in_required',session_mode:'hub',returnTo:'https://evil.example'},false);
  await assert.rejects(f.window.uatRequest('/me'),error=>error.session_mode==='hub'&&error.status===503);
});
function homeFixture(profileError,sessionMode,storage=new Map()){
  const nodes=new Map(),handlers={},destinations=[];
  function element(){return {dataset:{},hidden:true,value:'',elements:new Proxy({},{get:(o,k)=>o[k]??=element()}),
    querySelector(){return element();},querySelectorAll(){return [];},addEventListener(){},reset(){},setAttribute(){},removeAttribute(){}};}
  const document={documentElement:{dataset:{sessionMode}},getElementById:id=>{if(!nodes.has(id))nodes.set(id,element());return nodes.get(id);}};
  const location={search:'',replace:value=>destinations.push(value),reload(){}};
  const window={addEventListener:(name,handler)=>{handlers[name]=handler;}};
  const sessionStorage={getItem:key=>storage.get(key)??null,setItem:(key,value)=>storage.set(key,value),removeItem:key=>storage.delete(key)};
  const uatRequest=()=>profileError?Promise.reject(profileError):Promise.resolve({planner_role:'team',planner_tabs:['w'],cash_role:'none',system_role:'user'});
  vm.runInNewContext(homeScript,{document,window,location,sessionStorage,uatRequest,URLSearchParams,TextEncoder,showMyTasks(){},showCalendar(){}});
  return {nodes,handlers,destinations};
}
test('Hub-only initial profile failures never expose native login fields',async()=>{
  for(const status of [401,403,503]){
    const h=homeFixture(Object.assign(new Error('fixture'),{status,code:status===403?'forbidden':'sign_in_required',session_mode:'hub'}));
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(h.nodes.get('sign-in').hidden,true);
    assert.deepEqual(h.destinations,status===401?['/auth/sso/start']:[]);
    if(status!==401)assert.equal(h.nodes.get('hub-session-error').hidden,false);
  }
});
test('profile network failure shows unavailable while legacy 401 keeps UAT login',async()=>{
  const offline=homeFixture(new TypeError('synthetic network failure'));await new Promise(resolve=>setImmediate(resolve));
  assert.equal(offline.nodes.get('sign-in').hidden,true);assert.equal(offline.nodes.get('hub-session-error').hidden,false);assert.deepEqual(offline.destinations,[]);
  const legacy=homeFixture(Object.assign(new Error('fixture'),{status:401,code:'sign_in_required'}));await new Promise(resolve=>setImmediate(resolve));
  assert.equal(legacy.nodes.get('sign-in').hidden,false);assert.deepEqual(legacy.destinations,[]);
});
test('Hub-only document never shows native login if an intermediary omits the error hint',async()=>{
  for(const status of [401,403,503]){
    const h=homeFixture(Object.assign(new Error('fixture'),{status,code:'sign_in_required'}),'hub');
    await new Promise(resolve=>setImmediate(resolve));assert.equal(h.nodes.get('sign-in').hidden,true);
    assert.deepEqual(h.destinations,status===401?['/auth/sso/start']:[]);
  }
});
test('Hub reauthentication is bounded per tab and resets after a successful profile',async()=>{
  const storage=new Map(),expired=Object.assign(new Error('fixture'),{status:401,code:'sign_in_required',session_mode:'hub'});
  const first=homeFixture(expired,'hub',storage);await new Promise(resolve=>setImmediate(resolve));assert.deepEqual(first.destinations,['/auth/sso/start']);
  const repeated=homeFixture(expired,'hub',storage);await new Promise(resolve=>setImmediate(resolve));assert.deepEqual(repeated.destinations,[]);assert.equal(repeated.nodes.get('hub-session-error').hidden,false);
  const success=homeFixture(null,'hub',storage);await new Promise(resolve=>setImmediate(resolve));assert.equal(success.nodes.get('workspace').hidden,false);
  const afterSuccess=homeFixture(expired,'hub',storage);await new Promise(resolve=>setImmediate(resolve));assert.deepEqual(afterSuccess.destinations,['/auth/sso/start']);
});
test('unavailable tab storage fails closed without a reauthentication loop',async()=>{
  const storage={get(){throw Error('blocked');},set(){throw Error('blocked');},delete(){throw Error('blocked');}};
  const expired=Object.assign(new Error('fixture'),{status:401,code:'sign_in_required',session_mode:'hub'});
  const h=homeFixture(expired,'hub',storage);await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(h.destinations,[]);assert.equal(h.nodes.get('sign-in').hidden,true);assert.equal(h.nodes.get('hub-session-error').hidden,false);
});
test('expired loaded Hub workspace returns to the root entry',async()=>{
  const h=homeFixture();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(h.nodes.get('workspace').hidden,false);h.handlers['uat:sign-in-required']();
  assert.equal(h.nodes.get('workspace').hidden,true);assert.deepEqual(h.destinations,['/']);
});
