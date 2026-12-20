import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';
import {test} from 'node:test';

async function fixture() {
  const events = new Map(), timers = new Map(), sockets = [];
  let now = 0, id = 0;
  const target = name => ({
    addEventListener(type, fn) {events.set(name+type, fn);},
    removeEventListener(type, fn) {if(events.get(name+type) === fn) events.delete(name+type);}
  });
  const window = target('window'), document = {...target('document'), hidden:false};
  const navigator = {onLine:true};
  class WebSocket {
    constructor(url) { this.url=url;this.readyState=0;this.sent=[];sockets.push(this); }
    send(data) {this.sent.push(data);}
    close() {this.readyState=3;this.onclose?.({});}
    open() {this.readyState=1;this.onopen?.({});}
    message(data) {this.onmessage?.({data:typeof data==='string'?data:JSON.stringify(data)});}
  }
  const source = await readFile(new URL('../public/auto-refresh.js',import.meta.url),'utf8').catch(()=> '');
  runInNewContext(source,{window,document,navigator,AbortController,WebSocket,URL,
    location:{origin:'https://hamhang.example',href:'https://hamhang.example/planner.html?secret=must-not-copy'},Date:{now:()=>now},
    setTimeout(fn,delay) {const key=++id;timers.set(key,{fn,time:now+delay});return key;},
    clearTimeout(key) {timers.delete(key);}});
  assert.equal(typeof window.startAutoRefresh,'function','automatic refresh scheduler must be available');
  const flush = async()=>{for(let i=0;i<8;i++) await Promise.resolve();};
  return {document,navigator,window,timers,sockets,
    event:async(name,type)=>{events.get(name+type)?.();await flush();},
    tick:async(ms)=>{now+=ms;for(const [key,timer] of [...timers]) if(timer.time<=now){timers.delete(key);timer.fn();}await flush();},
    start:options=>window.startAutoRefresh(options)};
}

test('refresh runs on a 15 second schedule, never before the first interval', async()=>{
  const f=await fixture();let calls=0;
  const control=f.start({refresh:async()=>{calls++;}});
  await f.tick(14999);assert.equal(calls,0);
  await f.tick(1);assert.equal(calls,1);
  await f.tick(15000);assert.equal(calls,2);
  control.stop();await f.tick(60000);assert.equal(calls,2);
});
test('Hub sessions use the guarded sync channel',async()=>{
  const f=await fixture();f.document.documentElement={dataset:{sessionMode:'hub'}};
  const control=f.start({areas:['tasks'],refresh:async()=>{}});
  assert.equal(f.sockets.length,1);f.sockets[0].open();assert.deepEqual(f.sockets[0].sent,['ping']);control.stop();
});
test('hidden and offline tabs pause then refresh on return',async()=>{
  const f=await fixture();let calls=0;
  f.start({refresh:async()=>{calls++;}});
  f.document.hidden=true;await f.event('document','visibilitychange');await f.tick(30000);assert.equal(calls,0);
  f.document.hidden=false;await f.event('document','visibilitychange');await f.tick(250);assert.equal(calls,1);
  f.navigator.onLine=false;await f.event('window','offline');await f.tick(30000);assert.equal(calls,1);
  f.navigator.onLine=true;await f.event('window','online');await f.tick(250);assert.equal(calls,2);
});
test('draft guard defers refresh and requests cannot overlap',async()=>{
  const f=await fixture();let busy=true,calls=0,release;
  const c=f.start({canRefresh:()=>!busy,refresh:()=>{calls++;return new Promise(r=>{release=r;});}});
  await f.tick(15000);assert.equal(calls,0);busy=false;
  await f.tick(15000);assert.equal(calls,1);
  c.request();c.request();await f.tick(50000);assert.equal(calls,1);
  release();await f.tick(0);c.stop();
});
test('failed requests back off, retry and reset delay after recovery',async()=>{
  const f=await fixture();let calls=0,errors=0;
  f.start({refresh:async()=>{if(++calls<=2) throw new Error('offline upstream');},onError:()=>errors++});
  await f.tick(15000);assert.equal(calls,1);assert.equal(errors,1);
  await f.tick(29999);assert.equal(calls,1);await f.tick(1);assert.equal(calls,2);
  await f.tick(60000);assert.equal(calls,3);
  await f.tick(15000);assert.equal(calls,4);
});
test('page exit stops future calls and removes wake listeners',async()=>{
  const f=await fixture();let calls=0;
  f.start({refresh:async()=>calls++});
  await f.event('window','pagehide');await f.tick(30000);await f.event('window','focus');await f.tick(5000);
  assert.equal(calls,0);
});

test('a stalled background fetch is aborted so a retry can run',async()=>{
  const f=await fixture();let calls=0,errors=0,aborted=false;
  f.start({refresh:async({signal}={})=>{
    calls++;
    if(calls>1) return;
    return new Promise((resolve,reject)=>{
      signal?.addEventListener('abort',()=>{aborted=true;reject(new Error('request timeout'));});
    });
  },onError:()=>errors++});
  await f.tick(15000);assert.equal(calls,1);
  await f.tick(20000);assert.equal(aborted,true);assert.equal(errors,1);
  await f.tick(30000);assert.equal(calls,2);
});

test('a failed parallel refresh cancels the other unfinished read before retrying',async()=>{
  const f=await fixture();let siblingAborted=false;
  f.start({refresh:({signal})=>Promise.all([
    Promise.reject(new Error('first read failed')),
    new Promise((resolve,reject)=>signal.addEventListener('abort',()=>{siblingAborted=true;reject(new Error('cancel sibling'));}))
  ])});
  await f.tick(15000);assert.equal(siblingAborted,true);
});

test('same-origin invalidation refreshes only its consumer and coalesces a burst',async()=>{
  const f=await fixture();let calls=0;
  const c=f.start({areas:['planner'],refresh:async()=>calls++});
  assert.equal(f.sockets.length,1,'push should establish one connection for the active page');
  assert.equal(f.sockets[0].url,'wss://hamhang.example/api/sync');
  f.sockets[0].open();await f.tick(250);assert.equal(calls,1,'reconnection reconciles current data');
  f.sockets[0].message({type:'invalidate',areas:['tasks']});await f.tick(250);assert.equal(calls,1);
  f.sockets[0].message('invalid json');f.sockets[0].message({type:'data',areas:['planner']});
  f.sockets[0].message({type:'invalidate',areas:'planner'});await f.tick(250);assert.equal(calls,1);
  f.sockets[0].message({type:'invalidate',areas:['planner']});
  f.sockets[0].message({type:'invalidate',areas:['planner','tasks']});
  await f.tick(249);assert.equal(calls,1);await f.tick(1);assert.equal(calls,2);
  c.stop();
});

test('review push subscribes to one scope and coalesces only matching cursor invalidations',async()=>{
  const f=await fixture();let calls=0;
  const scope='44444444-4444-4444-8444-444444444444';
  const c=f.start({areas:['review'],scopeId:scope,refresh:async()=>calls++});
  assert.equal(f.sockets.length,1);
  assert.equal(f.sockets[0].url,'wss://hamhang.example/api/sync?area=review&scope='+scope);
  f.sockets[0].open();await f.tick(250);assert.equal(calls,1);
  f.sockets[0].message({type:'invalidate',area:'review',scope_id:'55555555-5555-4555-8555-555555555555',cursor:1,version:1});
  f.sockets[0].message({type:'invalidate',area:'review',scope_id:scope,cursor:-1,version:1});
  f.sockets[0].message({type:'invalidate',areas:['review']});
  await f.tick(250);assert.equal(calls,1);
  for(let cursor=2;cursor<6;cursor++)f.sockets[0].message({type:'invalidate',area:'review',scope_id:scope,cursor,version:cursor});
  await f.tick(249);assert.equal(calls,1);await f.tick(1);assert.equal(calls,2);
  c.stop();
});

test('an invalid review scope keeps the guarded polling fallback without opening a socket',async()=>{
  const f=await fixture();let calls=0;
  f.start({areas:['review'],scopeId:'not-a-scope',refresh:async()=>calls++});
  assert.equal(f.sockets.length,0);
  await f.tick(15000);assert.equal(calls,1);
});

test('a pushed update waits without API calls while editing then applies within one second of closing',async()=>{
  const f=await fixture();let busy=true,calls=0;
  f.start({areas:['tasks'],canRefresh:()=>!busy,refresh:async()=>calls++});
  assert.equal(f.sockets.length,1);
  f.sockets[0].open();f.sockets[0].message({type:'invalidate',areas:['tasks']});
  await f.tick(250);for(let i=0;i<70;i++) await f.tick(500);
  assert.equal(calls,0,'guard retries must not poll the APIs');
  busy=false;await f.tick(500);assert.equal(calls,1);
});

test('a read discarded after a draft opens remains pending until the guard is safe',async()=>{
  const f=await fixture();let busy=false,calls=0,release;
  f.start({areas:['planner'],canRefresh:()=>!busy,refresh:()=>{
    calls++;return calls===1?new Promise(r=>release=r):Promise.resolve(true);
  }});
  assert.equal(f.sockets.length,1);f.sockets[0].open();await f.tick(250);assert.equal(calls,1);
  busy=true;release(false);await f.tick(0);await f.tick(500);assert.equal(calls,1);
  busy=false;await f.tick(500);assert.equal(calls,2,'discarded push response must not lose its invalidation');
});

test('connected fallback is less frequent and disconnect resumes polling with bounded reconnect backoff',async()=>{
  const f=await fixture();let calls=0;
  f.start({areas:['planner'],refresh:async()=>calls++});
  assert.equal(f.sockets.length,1);f.sockets[0].open();await f.tick(250);assert.equal(calls,1);
  await f.tick(29999);assert.equal(calls,1);await f.tick(1);assert.equal(calls,2);
  f.sockets[0].close();await f.tick(250);assert.equal(calls,3);
  await f.tick(750);assert.equal(f.sockets.length,2);
  f.sockets[1].close();await f.tick(1999);assert.equal(f.sockets.length,2);
  await f.tick(1);assert.equal(f.sockets.length,3);
  f.sockets[2].close();await f.tick(3999);assert.equal(f.sockets.length,3);
  await f.tick(1);assert.equal(f.sockets.length,4);
  // Let the latest connection remain pending: periodic reads still protect availability.
  const before=calls;await f.tick(15000);assert.equal(calls,before+1);
});

test('hidden offline and stopped pages close push connections and ignore late socket events',async()=>{
  const f=await fixture();let calls=0;
  const c=f.start({areas:['tasks'],refresh:async()=>calls++});
  assert.equal(f.sockets.length,1);const old=f.sockets[0];old.open();await f.tick(250);
  f.document.hidden=true;await f.event('document','visibilitychange');assert.equal(old.readyState,3);
  old.message({type:'invalidate',areas:['tasks']});await f.tick(60000);assert.equal(calls,1);assert.equal(f.sockets.length,1);
  f.document.hidden=false;await f.event('document','visibilitychange');assert.equal(f.sockets.length,2);
  await f.tick(250);assert.equal(calls,2);
  f.navigator.onLine=false;await f.event('window','offline');assert.equal(f.sockets[1].readyState,3);
  await f.tick(60000);assert.equal(f.sockets.length,2);
  f.navigator.onLine=true;await f.event('window','online');assert.equal(f.sockets.length,3);
  c.stop();assert.equal(f.sockets[2].readyState,3);await f.tick(60000);assert.equal(calls,2);
});

test('push storms cannot override a failed-read backoff',async()=>{
  const f=await fixture();let calls=0;
  f.start({areas:['planner'],refresh:async()=>{calls++;throw new Error('upstream unavailable');}});
  assert.equal(f.sockets.length,1);const socket=f.sockets[0];socket.open();await f.tick(250);assert.equal(calls,1);
  for(let i=0;i<20;i++){socket.message({type:'invalidate',areas:['planner']});await f.tick(250);}
  assert.equal(calls,1,'invalidation burst must not hammer failed upstream APIs');
});

test('a stalled push handshake is closed and retried while polling remains available',async()=>{
  const f=await fixture();let calls=0;
  const c=f.start({areas:['planner'],refresh:async()=>calls++});
  await f.tick(10000);assert.equal(f.sockets[0].readyState,3,'stalled handshake must not block reconnection forever');
  await f.tick(1000);assert.equal(f.sockets.length,2);
  await f.tick(15000);assert(calls>0,'fallback should continue despite unavailable push');
  c.stop();
});

test('an invalidation received while a read is running triggers a second non-overlapping read',async()=>{
  const f=await fixture();let calls=0,release;
  f.start({areas:['tasks'],refresh:()=>{calls++;return calls===1?new Promise(resolve=>release=resolve):Promise.resolve(true);}});
  assert.equal(f.sockets.length,1);const socket=f.sockets[0];socket.open();await f.tick(250);
  socket.message({type:'invalidate',areas:['tasks']});await f.tick(1000);assert.equal(calls,1);
  release(true);await f.tick(0);await f.tick(500);assert.equal(calls,2);
});

test('each connected socket sends one initial ping and pong does not trigger a read',async()=>{
  const f=await fixture();let calls=0;
  const c=f.start({areas:['tasks'],refresh:async()=>calls++});
  const socket=f.sockets[0];assert.deepEqual(socket.sent,[]);
  socket.open();assert.deepEqual(socket.sent,['ping']);await f.tick(250);assert.equal(calls,1);
  socket.message('pong');await f.tick(250);assert.equal(calls,1);
  socket.close();await f.tick(1000);f.sockets[1].open();assert.deepEqual(f.sockets[1].sent,['ping']);
  c.stop();
});

test('a failed initial ping closes the socket and reconnects without breaking fallback reads',async()=>{
  const f=await fixture();let calls=0;
  const c=f.start({areas:['tasks'],refresh:async()=>calls++});
  const socket=f.sockets[0];socket.send=()=>{throw new Error('socket unavailable');};
  assert.doesNotThrow(()=>socket.open());assert.equal(socket.readyState,3);
  await f.tick(250);assert.equal(calls,1);
  await f.tick(750);assert.equal(f.sockets.length,2);
  c.stop();
});

