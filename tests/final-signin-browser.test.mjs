import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,rm,open,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createSignedOutShell} from '../local-uat/signed-out-shell.mjs';

test('signed-out and activation controls follow language without submitting', {timeout:180000},async()=>{
  const shell=createSignedOutShell({testDriver:true});
  const profile=await mkdtemp(join(tmpdir(),'pl-signin-locale-'));
  try {
    await new Promise((ok,bad)=>shell.server.once('error',bad).listen(0,'127.0.0.1',ok));
    const port=shell.server.address().port;
    const output=await open(join(profile,'result.html'),'w');
    const chrome=spawn('C:/Program Files/Google/Chrome/Application/chrome.exe',[
      '--headless','--disable-gpu','--disable-background-networking','--no-first-run',`--user-data-dir=${profile}`,'--virtual-time-budget=7000','--dump-dom',`http://127.0.0.1:${port}/__signin-locale-test`
    ],{stdio:['ignore',output.fd,'ignore'],windowsHide:true});
    let timer;
    try {await Promise.race([new Promise((ok,bad)=>{chrome.once('error',bad);chrome.once('exit',code=>code===0?ok():bad(Error('Chromium exited unsuccessfully')));}),
      new Promise((_,bad)=>{timer=setTimeout(()=>{chrome.kill();bad(Error('Chromium timed out'));},150000);})]);}
    finally {clearTimeout(timer);await output.close();}
    const stdout=await readFile(join(profile,'result.html'),'utf8');
    const result=/data-locale-test="([^"]+)"/.exec(stdout)?.[1]??'test did not finish';
    assert.equal(result,'PASS');assert.equal(shell.postCount(),0);
  } finally {
    shell.server.closeAllConnections();await new Promise(ok=>shell.server.close(ok));await rm(profile,{recursive:true,force:true,maxRetries:3});
  }
});
