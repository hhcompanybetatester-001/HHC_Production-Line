import { createServer } from 'node:http';
import { readFile, mkdtemp } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import worker from '../worker.mjs';

// Isolated localhost/browser smoke. Synthetic upstream and session only.
const project='10000000-0000-4000-8000-000000000001', actor='10000000-0000-4000-8000-000000000002', stage='10000000-0000-4000-8000-000000000003';
const beforeFetch=globalThis.fetch;
globalThis.fetch=async (input,info)=>{
  const path=new URL(input).pathname;
  assert.equal(new Headers(info.headers).get('authorization'),'Bearer synthetic-session');
  if(path.endsWith('/uat_workflow_context')) return Response.json({can_create:true,can_settings:true,profile:{user_id:actor}});
  if(path.endsWith('/uat_workflow_list')) return Response.json({projects:[{id:project,title:'Synthetic project',planner_id:actor}]});
  assert.ok(path.endsWith('/uat_workflow_kpi'));
  const {starts_on,ends_on}=JSON.parse(info.body);
  return Response.json({starts_on,ends_on,timezone:'Asia/Bangkok',rows:[
    {actor_id:actor,actor_name:'Reviewer',project_id:project,stage_id:stage,stage_number:1,activity:'returned',reviewer_wait_seconds:42},
    {actor_id:actor,actor_name:'Reviewer',project_id:project,stage_id:actor,stage_number:2,activity:'review_approved',reviewer_wait_seconds:24},
  ]});
};
const probe="const delay=()=>new Promise(r=>setTimeout(r,25));\nasync function ready(check){for(let i=0;i<350;i++){if(check())return;await delay();}throw Error('timeout awaiting control');}\ntry {\n const form=document.querySelector('#kpi-form'), csv=document.querySelector('#kpi-csv'), xlsx=document.querySelector('#kpi-xlsx'), stage=document.querySelector('#kpi-stage');\n const downloads=[];\n HTMLAnchorElement.prototype.click=function(){downloads.push(this.download);};\n const realCreate=URL.createObjectURL;\n URL.createObjectURL=function(blob){downloads.push(blob);return realCreate(blob);};\n await ready(()=>form.elements.project.options.length===2); form.elements.project.selectedIndex=1; form.requestSubmit();\n await ready(()=>!csv.disabled&&!xlsx.disabled);\n if(form.elements.actor.options.length!==2||stage.options.length!==3)throw Error('options missing');\n stage.selectedIndex=1;stage.dispatchEvent(new Event('change',{bubbles:true}));csv.click();\n const csvText=await downloads[0].text();\n if(downloads.length!==2||!csvText.includes('returned')||csvText.includes('review_approved'))throw Error('CSV filtering failed');\n xlsx.click();await ready(()=>downloads.length===4);\n const bytes=new Uint8Array(await downloads[2].arrayBuffer());\n if(bytes[0]!==80||bytes[1]!==75||!downloads[3].endsWith('.xlsx'))throw Error('invalid XLSX');\n document.body.dataset.kpiSmoke='passed';\n} catch(error){document.body.dataset.kpiSmoke='failed';document.body.dataset.kpiError=error.message;}";
const assets={fetch:async req=>{
  const path=new URL(req.url).pathname;
  if(path==='/kpi-smoke.js') return new Response(probe,{headers:{'content-type':'text/javascript'}});
  const file=path.slice(1);
  if(!/^[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)?$/i.test(file)) return new Response('',{status:404});
  let bytes;
  try{bytes=await readFile(new URL('../public/'+file,import.meta.url));}catch{return new Response('',{status:404});}
  if(file==='workflows.kpi.html')bytes=bytes.toString('utf8').replace('</body>','<script type="module" src="/kpi-smoke.js"></script></body>');
  const mime=file.endsWith('.js')?'text/javascript':file.endsWith('.css')?'text/css':file.endsWith('.html')?'text/html':'application/octet-stream';
  return new Response(bytes,{headers:{'content-type':mime+';charset=utf-8'}});
}};
const env={APP_ENV:'UAT',APP_MODULES:'planner',SUPABASE_URL:'https://synthetic.invalid',SUPABASE_PUBLISHABLE_KEY:'synthetic-key',ASSETS:assets};
const server=createServer(async(req,res)=>{
  try{
    const url='http://127.0.0.1:'+server.address().port+req.url;
    let reply;
    if(req.url==='/kpi-smoke.js') reply=await assets.fetch(new Request(url));
    else if(req.url==='/') reply=new Response('',{status:302,headers:{location:'/workflows.html','set-cookie':'hamhang_dev_session=synthetic-session; Path=/; HttpOnly'}});
    else reply=await worker.fetch(new Request(url,{headers:req.headers}),env);
    res.writeHead(reply.status,Object.fromEntries(reply.headers));res.end(Buffer.from(await reply.arrayBuffer()));
  }catch(err){res.writeHead(500);res.end(err.message);}
});
await new Promise((resolve,reject)=>{server.listen(0,'127.0.0.1',resolve);server.once('error',reject);});
try{
  const entry=process.argv[2]; assert.ok(entry,'Supply the installed Playwright index.mjs path');
  const {chromium}=await import(pathToFileURL(entry));
  const browser=await chromium.launch({headless:true,executablePath:process.argv[3]||undefined});
  try{
    const page=await browser.newPage({viewport:{width:375,height:780}});
    page.on('pageerror',e=>console.error('BROWSER ERROR',e.message));page.on('response',r=>console.log('HTTP',r.status(),r.url()));
    await page.goto('http://127.0.0.1:'+server.address().port+'/');
    await page.locator('#wf-kpi-link').click();
    await page.waitForFunction(()=>document.body.dataset.kpiSmoke,{},{timeout:20000});
    const outcome=await page.locator('body').getAttribute('data-kpi-smoke');
    assert.equal(outcome,'passed',(await page.locator('body').getAttribute('data-kpi-error'))+' / '+(await page.locator('#kpi-status').innerText()));
  }finally{await browser.close();}
  console.log('KPI Chrome smoke: form, stage filter, CSV and XLSX blobs, localhost synthetic transport PASS');
} finally{server.close();globalThis.fetch=beforeFetch;}
