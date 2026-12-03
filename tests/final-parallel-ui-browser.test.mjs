import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,rm,open,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createParallelUiShell} from '../local-uat/parallel-ui-shell.mjs';

test('Planner form language and recovery presentation, mocked context only', {timeout:180000},async()=>{
 const shell=createParallelUiShell(),profile=await mkdtemp(join(tmpdir(),'pl-parallel-ui-'));
 try {
  await new Promise((ok,bad)=>shell.server.once('error',bad).listen(0,'127.0.0.1',ok));
  const output=await open(join(profile,'result.html'),'w');
  const chrome=spawn('C:/Program Files/Google/Chrome/Application/chrome.exe',[
    '--headless','--disable-gpu','--disable-background-networking','--no-first-run',`--user-data-dir=${profile}`,
    '--virtual-time-budget=12000','--dump-dom',`http://127.0.0.1:${shell.server.address().port}/__parallel-ui-test?launch=1`
  ],{stdio:['ignore',output.fd,'ignore'],windowsHide:true});
  let timer;
  try {await Promise.race([new Promise((ok,bad)=>{chrome.once('error',bad);chrome.once('exit',code=>code===0?ok():bad(Error('Chromium exited unsuccessfully')));}),
    new Promise((_,bad)=>{timer=setTimeout(()=>{chrome.kill();bad(Error('Chromium timed out'));},150000);})]);}
  finally {clearTimeout(timer);await output.close();}
  const html=await readFile(join(profile,'result.html'),'utf8');
  assert.equal(/data-parallel-ui-test="([^"]+)"/.exec(html)?.[1]??'did not finish','PASS',JSON.stringify(shell.paths()));
  assert.equal(shell.postCount(),5);
  assert.equal(shell.submitted().configuration.title,'Synthetic ชื่องาน  ');
  assert.equal(shell.submitted().configuration.brief,'Synthetic brief  ');
 } finally {
  shell.server.closeAllConnections();await new Promise(ok=>shell.server.close(ok));await rm(profile,{recursive:true,force:true,maxRetries:3});
 }
});

test('stopping an uncommitted request restores the available draft, mocked source only', {timeout:180000},async()=>{
 const shell=createParallelUiShell(),profile=await mkdtemp(join(tmpdir(),'pl-parallel-retained-'));
 try {
  await new Promise((ok,bad)=>shell.server.once('error',bad).listen(0,'127.0.0.1',ok));
  const output=await open(join(profile,'result.html'),'w');
  const chrome=spawn('C:/Program Files/Google/Chrome/Application/chrome.exe',[
    '--headless','--disable-gpu','--disable-background-networking','--no-first-run',`--user-data-dir=${profile}`,
    '--virtual-time-budget=12000','--dump-dom',`http://127.0.0.1:${shell.server.address().port}/__parallel-ui-test?launch=1&scenario=keep`
  ],{stdio:['ignore',output.fd,'ignore'],windowsHide:true});
  let timer;
  try {await Promise.race([new Promise((ok,bad)=>{chrome.once('error',bad);chrome.once('exit',code=>code===0?ok():bad(Error('Chromium exited unsuccessfully')));}),
    new Promise((_,bad)=>{timer=setTimeout(()=>{chrome.kill();bad(Error('Chromium timed out'));},150000);})]);}
  finally {clearTimeout(timer);await output.close();}
  const html=await readFile(join(profile,'result.html'),'utf8');
  assert.equal(/data-parallel-ui-test="([^"]+)"/.exec(html)?.[1]??'did not finish','PASS',JSON.stringify(shell.paths()));
  assert.equal(shell.postCount(),5);
 } finally {shell.server.closeAllConnections();await new Promise(ok=>shell.server.close(ok));await rm(profile,{recursive:true,force:true,maxRetries:3});}
});

test('open Planner rejects changed browser account, mocked source only', {timeout:180000},async()=>{
 const shell=createParallelUiShell(),profile=await mkdtemp(join(tmpdir(),'pl-parallel-mixed-'));
 try {
  await new Promise((ok,bad)=>shell.server.once('error',bad).listen(0,'127.0.0.1',ok));
  const output=await open(join(profile,'result.html'),'w');
  const chrome=spawn('C:/Program Files/Google/Chrome/Application/chrome.exe',[
    '--headless','--disable-gpu','--disable-background-networking','--no-first-run',`--user-data-dir=${profile}`,
    '--virtual-time-budget=12000','--dump-dom',`http://127.0.0.1:${shell.server.address().port}/__parallel-ui-test?launch=1&scenario=mixed`
  ],{stdio:['ignore',output.fd,'ignore'],windowsHide:true});
  let timer;
  try {await Promise.race([new Promise((ok,bad)=>{chrome.once('error',bad);chrome.once('exit',code=>code===0?ok():bad(Error('Chromium exited unsuccessfully')));}),
    new Promise((_,bad)=>{timer=setTimeout(()=>{chrome.kill();bad(Error('Chromium timed out'));},150000);})]);}
  finally {clearTimeout(timer);await output.close();}
  const html=await readFile(join(profile,'result.html'),'utf8');
  assert.equal(/data-parallel-ui-test="([^"]+)"/.exec(html)?.[1]??'did not finish','PASS',JSON.stringify(shell.paths()));
  assert.equal(shell.mixedDenied(),1);assert.equal(shell.submitted().expected_actor_id,'00000000-0000-4000-8000-000000000001');
 } finally {
  shell.server.closeAllConnections();await new Promise(ok=>shell.server.close(ok));await rm(profile,{recursive:true,force:true,maxRetries:3});
 }
});

for(const scenario of ['commit','pending','lock']) test('recovery '+scenario+' outcome in browser, mocked source only', {timeout:180000},async()=>{
 const shell=createParallelUiShell(),profile=await mkdtemp(join(tmpdir(),'pl-parallel-outcome-'));
 try {
  await new Promise((ok,bad)=>shell.server.once('error',bad).listen(0,'127.0.0.1',ok));
  const output=await open(join(profile,'result.html'),'w');
  const chrome=spawn('C:/Program Files/Google/Chrome/Application/chrome.exe',[
    '--headless','--disable-gpu','--disable-background-networking','--no-first-run',`--user-data-dir=${profile}`,
    '--virtual-time-budget=12000','--dump-dom',`http://127.0.0.1:${shell.server.address().port}/__parallel-ui-test?launch=1&scenario=${scenario}`
  ],{stdio:['ignore',output.fd,'ignore'],windowsHide:true});
  let timer;
  try {await Promise.race([new Promise((ok,bad)=>{chrome.once('error',bad);chrome.once('exit',code=>code===0?ok():bad(Error('Chromium exited unsuccessfully')));}),
    new Promise((_,bad)=>{timer=setTimeout(()=>{chrome.kill();bad(Error('Chromium timed out'));},150000);})]);}
  finally {clearTimeout(timer);await output.close();}
  const html=await readFile(join(profile,'result.html'),'utf8');
  assert.equal(/data-parallel-ui-test="([^"]+)"/.exec(html)?.[1]??'did not finish','PASS',JSON.stringify(shell.paths()));
  assert.equal(shell.postCount(),scenario==='lock'?0:5);
  if(scenario==='commit')assert.equal(shell.navigatedProject(),shell.launchedProject());
 } finally {shell.server.closeAllConnections();await new Promise(ok=>shell.server.close(ok));await rm(profile,{recursive:true,force:true,maxRetries:3});}
});
