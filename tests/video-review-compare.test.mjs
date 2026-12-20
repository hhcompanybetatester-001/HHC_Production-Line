import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
const ids={project:'11111111-1111-4111-8111-111111111111',stage:'22222222-2222-4222-8222-222222222222',submission:'33333333-3333-4333-8333-333333333333',artifact:'44444444-4444-4444-8444-444444444444',other:'55555555-5555-4555-8555-555555555555',scope:'66666666-6666-4666-8666-666666666666'};
test('comparison checks both scopes, synchronizes playback, and invalidates stale loads',async()=>{
 const source=await readFile(new URL('../public/review.js',import.meta.url),'utf8');
 const code=source.slice(source.indexOf('let compareGeneration ='),source.indexOf('async function exchangeMedia(action)'));
 const handlers={},elements={}, calls=[];
 const mk=(name)=>elements[name]={hidden:true,readyState:1,currentTime:0,duration:10,paused:true,playbackRate:1,addEventListener:(n,f)=>handlers[name+':'+n]=f,pause(){this.paused=true},play(){this.paused=false;return Promise.resolve()},removeAttribute(){this.src=''},load(){}};
 const cv=mk('review-compare-video');for(const id of ['review-compare-form','review-compare-status','review-compare-close','review-compare-link'])mk(id);
 const main=mk('main');main.hidden=false;main.currentTime=7;main.paused=false;
 const origin='https://example.test';const query=new URLSearchParams({project:ids.project,stage:ids.stage,submission:ids.other,artifact:ids.artifact});
 let resolveScope=true,release;
 const ctx={URL,URLSearchParams,Date,Number,Math,location:{origin,href:origin+'/review.html'},uuid:/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i,model:{scope:{project_id:ids.project,stage_id:ids.stage,submission_id:ids.submission}},byId:id=>elements[id],video:main,window:{addEventListener(){}},setTimeout:()=>1,clearTimeout(){},request:async(path)=>{calls.push(path);if(path.startsWith('/review/resolve')){if(!resolveScope)throw Error('denied');return {scope:{project_id:ids.project,stage_id:ids.stage,submission_id:ids.other,artifact_id:ids.artifact,id:ids.scope,revision_number:2}}}return {artifact_id:ids.artifact,agent_origin:origin,ticket:'mock'}},fetch:async()=>{if(release)await release;return {ok:true,json:async()=>({url:origin+'/v1/playback/mock',expires_at:Math.floor(Date.now()/1000)+60})}}};
 vm.createContext(ctx);vm.runInContext(code,ctx);
 await ctx.openCompare(origin+'/review.html?'+query);assert.equal(cv.hidden,false);handlers['review-compare-video:loadedmetadata']();assert.equal(cv.currentTime,7);assert.equal(cv.paused,true);
 main.readyState=2;handlers['main:timeupdate']();assert.equal(cv.paused,true);
 cv.readyState=4;handlers['review-compare-video:canplay']();assert.equal(cv.paused,true);
 main.readyState=4;handlers['main:playing']();assert.equal(cv.paused,false);
 main.seeking=true;handlers['main:seeking']();assert.equal(cv.paused,true);
 main.seeking=false;handlers['main:seeked']();assert.equal(cv.paused,false);
 main.paused=true;main.currentTime+=1/30;handlers['main:seeked']();assert.equal(cv.currentTime,main.currentTime);assert.equal(cv.paused,true);
 main.paused=false;main.currentTime=12;handlers['main:timeupdate']();assert.equal(cv.currentTime,10);assert.equal(cv.paused,true);
 await assert.rejects(ctx.openCompare('https://other.test/review.html?'+query));assert.equal(cv.hidden,true);
 query.set('stage',ids.project);await assert.rejects(ctx.openCompare(origin+'/review.html?'+query));query.set('stage',ids.stage);
 resolveScope=false;await assert.rejects(ctx.openCompare(origin+'/review.html?'+query));assert.equal(cv.hidden,true);resolveScope=true;
 let resume;release=new Promise(r=>resume=r);const pending=ctx.openCompare(origin+'/review.html?'+query);await new Promise(r=>setImmediate(r));ctx.closeCompare();resume();await pending;assert.equal(cv.hidden,true);
 assert.ok(calls.some(x=>x.includes('/media-ticket')));
});

async function playbackPair() {
 const source=await readFile(new URL('../public/review.js',import.meta.url),'utf8');
 const code=source.slice(source.indexOf('let compareGeneration ='),source.indexOf('async function exchangeMedia(action)'));
 const elements={};
 function player(id){
  const el=Object.assign(new EventTarget(),{currentTime:2,readyState:4,hidden:false,paused:false,duration:12,playbackRate:1,
    pause(){this.paused=true},play(){this.paused=false;return Promise.resolve()},removeAttribute(){},load(){},
    emit(name){this.dispatchEvent(new Event(name))}});
  elements[id]=el;return el;
 }
 const main=player('main'),other=player('review-compare-video');
 const ctx={video:main,window:new EventTarget(),byId:id=>elements[id]??player(id),clearTimeout,updatePlayback(){},showError:assert.fail};
 vm.runInNewContext(code,ctx);
 return {main,other,ctx};
}

test('a stalled comparison freezes the primary and resumes at the same frame',async()=>{
 const {main,other}=await playbackPair();
 other.readyState=2;other.emit('waiting');
 assert.equal(main.paused,true);
 main.emit('timeupdate');
 assert.equal(other.paused,true);
 other.readyState=4;other.emit('canplay');
 // Both clocks must start before the primary's asynchronous playing event.
 assert.equal(main.paused,false);assert.equal(other.paused,false);
 assert.equal(main.currentTime,other.currentTime);
});

test('a primary still buffering cannot let the other player advance alone',async()=>{
 const {main,other}=await playbackPair();
 other.readyState=2;other.emit('waiting');
 main.readyState=2;other.readyState=4;other.emit('canplay');
 assert.equal(other.paused,true);
 main.readyState=4;main.emit('playing');
 assert.equal(other.paused,false);
});

test('a user pause while waiting for the first frame cancels automatic resume',async()=>{
 const {main,other,ctx}=await playbackPair();
 other.readyState=0;other.duration=NaN;main.emit('playing');
 assert.equal(main.paused,true);
 ctx.togglePlayback();
 other.readyState=4;other.duration=12;other.emit('canplay');
 assert.equal(main.paused,true);assert.equal(other.paused,true);
});

test('a late canplay after closing comparison cannot restart playback',async()=>{
 const {main,other,ctx}=await playbackPair();
 other.readyState=2;other.emit('waiting');
 assert.equal(main.paused,true);
 ctx.closeCompare();other.readyState=4;other.emit('canplay');
 assert.equal(main.paused,true);
});

test('a paused primary and a shorter comparison do not trigger automatic playback',async()=>{
 const {main,other}=await playbackPair();
 main.paused=true;other.readyState=2;other.emit('waiting');
 other.readyState=4;other.emit('canplay');assert.equal(main.paused,true);
 main.paused=false;main.currentTime=8;other.duration=7;other.currentTime=7;
 other.readyState=2;other.emit('waiting');main.emit('timeupdate');
 assert.equal(main.paused,false);assert.equal(other.paused,true);
});

test('Thai comparison labels are readable',async()=>{
 for(const file of ['review.html','review.js']){
  const source=await readFile(new URL('../public/'+file,import.meta.url),'utf8');
  assert.doesNotMatch(source,/\?{3,}|\uFFFD/);
  assert.match(source,/เปรียบเทียบ/);
 }
});

test('a rounded first frame cannot trap both players in repeated canplay seeks',async()=>{
 const {main,other}=await playbackPair();
 let seeks=0;
 Object.defineProperty(other,'currentTime',{get(){return 0},set(){seeks++;other.seeking=true;other.readyState=1}});
 main.currentTime=.012;other.readyState=0;
 main.emit('playing');
 assert.equal(main.paused,true);
 other.readyState=1;other.emit('loadedmetadata');
 assert.equal(seeks,1);
 other.seeking=false;other.readyState=4;other.emit('canplay');
 assert.equal(seeks,1);assert.equal(main.paused,false);assert.equal(other.paused,false);
 main.paused=true;main.currentTime=.25;main.emit('seeking');
 assert.equal(seeks,2);
 other.seeking=false;other.readyState=4;other.emit('canplay');
 assert.equal(seeks,2);assert.equal(main.paused,true);
 other.readyState=0;other.emit('waiting');
 other.readyState=1;other.emit('loadedmetadata');
 assert.equal(seeks,3);
});
