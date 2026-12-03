// Isolated display test only: mocked context is not evidence of authorization.
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {dirname,extname,resolve,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'../public');
const driver=resolve(dirname(fileURLToPath(import.meta.url)),'../tests/fixtures/parallel-ui-driver.js');
const ids=Array.from({length:5},(_,i)=>'00000000-0000-4000-8000-'+String(i+11).padStart(12,'0'));
const json=(res,status,value)=>res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'}).end(JSON.stringify(value));
export function createParallelUiShell(){
 let posts=0,submitted,launches=0,mixedDenied=0,launchedProject,navigatedProject;const paths=[];
 const server=createServer(async(req,res)=>{try{
   const url=new URL(req.url,'http://127.0.0.1');
   if(url.pathname!=='/__parallel-tick') paths.push(req.method+' '+url.pathname);
   if(req.method==='GET'&&url.pathname==='/__parallel-tick')return res.writeHead(204,{'cache-control':'no-store'}).end();
   if(req.method==='POST'&&url.pathname==='/__switch-fake-session')return res.writeHead(204,{'set-cookie':'fake_session=B; Path=/; HttpOnly; SameSite=Strict','cache-control':'no-store'}).end();
   if(req.method==='GET'&&url.pathname==='/api/workflows/context')return json(res,200,{can_create:true,final_parallel_launch:true,
     profile:{user_id:'00000000-0000-4000-8000-000000000001',planner_role:'team',planner_tabs:['w']},
     defaults:{timezone:'Asia/Bangkok',cutoff:'23:59',day_policy:{mode:'calendar',weekdays:[1,2,3,4,5],holidays:[]}},
     people:ids.map((id,i)=>({user_id:id,full_name:'Synthetic '+i}))});
   if(req.method==='POST'&&url.pathname.startsWith('/api/workflows/')){
     posts++;let data='';for await(const chunk of req)data+=chunk;
     if(url.pathname==='/api/workflows/preview')return json(res,200,{valid:true});
     if(url.pathname.endsWith('/final-parallel-resolve')) {
       const input=JSON.parse(data);
       if((req.headers.cookie??'').includes('recovery_scenario=pending'))return json(res,503,{error:'workflow_unavailable'});
       const outcome=(req.headers.cookie??'').includes('recovery_scenario=commit')?'committed':'sealed';
       return json(res,200,{outcome,request_id:input.request_id,project_id:url.pathname.split('/')[3]});
     }
     if(url.pathname.endsWith('/final-parallel-launch')){
       submitted=JSON.parse(data);launches++;launchedProject=url.pathname.split('/')[3];
       if((req.headers.cookie??'').includes('fake_session=B') && submitted.expected_actor_id==='00000000-0000-4000-8000-000000000001'){
         mixedDenied++;return json(res,403,{error:'workflow_forbidden',message:'synthetic denial'});
       }
       if(launches===1)return json(res,200,{outcome:'rejected',reason:'validation',sealed:true,request_id:submitted.request_id,project_id:url.pathname.split('/')[3]});
       return json(res,502,{error:'workflow_unavailable',message:'synthetic response'});
     }
     return json(res,403,{error:'forbidden'});
   }
   if(req.method!=='GET'&&req.method!=='HEAD')return json(res,403,{error:'forbidden'});
   if(url.pathname.startsWith('/api/'))return json(res,403,{error:'forbidden'});
   if(url.pathname==='/workflows.html'&&url.searchParams.has('project')) {
     navigatedProject=url.searchParams.get('project');
     return res.writeHead(200,{'content-type':'text/html; charset=utf-8'}).end('<html><script>document.documentElement.dataset.parallelUiTest=localStorage.getItem("wf-final-parallel:00000000-0000-4000-8000-000000000001")?"FAIL: marker retained":"PASS"</script></html>');
   }
   let file=url.pathname==='/__parallel-ui-driver.js'?driver:resolve(root,'.'+(url.pathname==='/__parallel-ui-test'?'/workflows.html':url.pathname));
   if(file!==driver&&!file.startsWith(root+sep))return res.writeHead(404).end();
   let body=await readFile(file);
   if(url.pathname==='/__parallel-ui-test')body=Buffer.from(body.toString('utf8').replace('<head>','<head><script src="/__parallel-ui-driver.js"></script>'));
   const type={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.ico':'image/x-icon'}[extname(file)]??'application/octet-stream';
   const scenario=url.pathname==='/__parallel-ui-test'?url.searchParams.get('scenario'):null;
   res.writeHead(200,{'content-type':type,'cache-control':'no-store',...(scenario==='commit'||scenario==='pending'?{'set-cookie':'recovery_scenario='+scenario+'; Path=/; HttpOnly; SameSite=Strict'}:{}),'content-security-policy':"default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"});
   res.end(req.method==='HEAD'?undefined:body);
 }catch{res.writeHead(404).end();}});
 return {server,postCount:()=>posts,submitted:()=>submitted,paths:()=>paths,mixedDenied:()=>mixedDenied,launchedProject:()=>launchedProject,navigatedProject:()=>navigatedProject};
}
