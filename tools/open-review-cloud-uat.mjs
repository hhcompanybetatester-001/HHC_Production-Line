// Short-lived localhost bridge for a trusted tester on a single-user computer.
// Run with the already signed-in gcloud account. Do not publish or forward this port.
import {connect} from 'node:http2';
import {createServer} from 'node:http';
import {execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {pipeline} from 'node:stream/promises';
const origin='https://review-portal-uat-502294112869.asia-southeast1.run.app',local='http://127.0.0.1:47602';
const win=process.platform==='win32';
const auth=['auth','print-identity-token'];
const bearer=execFileSync(win?'cmd.exe':'gcloud',win?['/d','/c','gcloud.cmd',...auth]:auth,
 {encoding:'utf8',stdio:['ignore','pipe','ignore'],windowsHide:true,timeout:25000}).trim();
if(!bearer)throw Error('A signed-in Google Cloud account with UAT access is required');
const server=createServer(async(req,res)=>{
 if(req.headers.host!=='127.0.0.1:47602'||(req.headers.origin&&req.headers.origin!==local)||(!['none','same-origin',undefined].includes(req.headers['sec-fetch-site']))||
 !/^\/(?:[a-zA-Z0-9_?.&=\/-]*)$/.test(req.url)||req.url.startsWith('//')||!['GET','POST','PUT','HEAD'].includes(req.method)){
   res.writeHead(403);res.end();return;
 }
 if(req.url==='/stop'&&req.method==='POST'){res.end('closed');server.close();return}
 const client=connect(origin);
 try{
  const headers={':path':req.url,':method':req.method,'x-serverless-authorization':'Bearer '+bearer,'x-pl-uat':'1',origin};
  for(const key of ['range','content-type','content-length','x-qa-role','if-range','x-guest-link'])if(req.headers[key])headers[key]=req.headers[key];
  if(req.headers.authorization)headers['x-ticket']=req.headers.authorization;
  const stream=client.request(headers);client.on('error',()=>stream.destroy());
  const response=once(stream,'response');
  if(!['GET','HEAD'].includes(req.method))req.pipe(stream);
  const [h]=await response;
  const sent={};for(const k of ['content-type','content-range','accept-ranges','etag','cache-control','content-security-policy','x-content-type-options'])if(h[k])sent[k]=h[k];
  if(h['content-type']?.includes('json')){
    let str='';for await(const chunk of stream)str+=chunk;
    const x=JSON.parse(str);
    if(x.agent_origin===origin)x.agent_origin=local;
    if(x.url?.startsWith(origin+'/v1/playback/'))x.url=local+x.url.slice(origin.length);
    res.writeHead(h[':status'],sent);res.end(JSON.stringify(x));
  }else{
    if(h['content-length'])sent['content-length']=h['content-length'];
    res.writeHead(h[':status'],sent);await pipeline(stream,res);
  }
 }catch(e){if(!res.headersSent)res.writeHead(502);res.end()}
 finally{client.close()}
});
server.listen(47602,'127.0.0.1',()=>console.log('UAT http://127.0.0.1:47602/ (20 min, Ctrl+C to stop)'));
setTimeout(()=>server.close(),1200000).unref();
