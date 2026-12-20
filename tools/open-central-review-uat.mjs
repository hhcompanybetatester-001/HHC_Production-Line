import {createClient} from '../../AdminConsole/node_modules/@supabase/supabase-js/dist/index.mjs';
import {readFileSync} from 'node:fs';
// Operator-only test helper. Point the two *_FILE variables to Vault files, never paste keys.
// Needs gcloud signed in with invoke permission. Only preconfigured test accounts are used.
if(process.env.CLOUDSDK_CORE_PROJECT!=='hhc-video-review-uat')throw Error('UAT only');
const value=k=>readFileSync(process.env['HAMHANG_FINAL_UAT_SUPABASE_'+k+'_KEY_FILE'],'utf8').trim();
const apiRoot='https://ayflfeipizrfsulerrwc.supabase.co',pk=value('PUBLISHABLE');
const client=k=>createClient(apiRoot,k,{auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false}});
const adm=client(value('SECRET')).auth.admin;
const personas=['admin','planner','author','reviewA','reviewB','backup','noWork'];
const email=r=>'pl18review-'+r.toLowerCase()+'@hhc-uat.invalid';
async function login(role){
 if(!personas.includes(role))throw Error('unknown');
 const a=await adm.generateLink({type:'magiclink',email:email(role)});
 if(a.error||a.data.user?.app_metadata?.purpose!=='pl18-review')throw Error('link '+a.error?.code);
 const auth=client(pk).auth;
 const b=await auth.verifyOtp({type:'magiclink',token_hash:a.data.properties.hashed_token});
 if(b.error||!b.data.session||b.data.user.id!==a.data.user.id)throw Error('login '+b.error?.code);
 return {auth,token:b.data.session.access_token,id:b.data.user.id};
}
import {WebSocketServer} from 'ws';
import {connect} from 'node:http2';
import {createServer} from 'node:http';
import {execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {pipeline} from 'node:stream/promises';
const origin='https://review-central-uat-502294112869.asia-southeast1.run.app';
const bearer=execFileSync('cmd.exe',['/d','/c','gcloud.cmd','auth','print-identity-token'],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();
const active=new Map(),servers=[],peers=new Set();
const connections=new Set();
let stopping=false;
async function stop(){
 if(stopping)return;stopping=true;
 for(const p of peers)p.terminate();
 for(const s of servers){s.close();s.closeAllConnections()}
 for(const c of connections)c.destroy();
 for(const session of active.values()){
  const r=await session.auth.signOut({scope:'local'});console.log(r.error?'signout error':'signed out');if(r.error)process.exitCode=1;
  session.auth.stopAutoRefresh();
 }
}
async function open(role,port){
 const local='http://127.0.0.1:'+port;
 const identity=await login(role);active.set(role,identity);
 const server=createServer(async(req,res)=>{
 if(req.headers.host!=='127.0.0.1:'+port||(req.headers.origin&&req.headers.origin!==local)||(!['none','same-origin',undefined].includes(req.headers['sec-fetch-site']))||
 !/^\/(?:[a-zA-Z0-9_?.&=\/-]*)$/.test(req.url)||req.url.startsWith('//')||!['GET','POST','PUT','HEAD'].includes(req.method)){
   res.writeHead(403);res.end();return;
 }
 if(req.url==='/stop'&&req.method==='POST'){res.end('closed');setImmediate(stop);return}
 if(req.url.startsWith('/api/sync')){res.writeHead(403);res.end();return}
 const client=connect(origin);connections.add(client);client.once('close',()=>connections.delete(client));
 try{
  const headers={':path':req.url,':method':req.method,'x-serverless-authorization':'Bearer '+bearer,'x-pl-session':identity.token,origin};
  for(const key of ['range','content-type','content-length','if-range'])if(req.headers[key])headers[key]=req.headers[key];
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
    if(sent['content-security-policy'])sent['content-security-policy']+="; connect-src 'self' ws://127.0.0.1:"+port;
    res.writeHead(h[':status'],sent);await pipeline(stream,res);
  }
 }catch(e){if(!res.headersSent)res.writeHead(502);res.end()}
 finally{client.close()}
});

const ws=new WebSocketServer({noServer:true,maxPayload:80});
server.on('upgrade',async(req,socket,head)=>{
 if(req.headers.host!=='127.0.0.1:'+port ||req.headers.origin!==local||!/^\/api\/sync\?area=review&scope=[a-f0-9-]{36}$/.test(req.url))return socket.destroy();
 const client=connect(origin);connections.add(client);client.once('close',()=>connections.delete(client));
 const stream=client.request({':path':req.url,':method':'GET','x-serverless-authorization':'Bearer '+bearer,'x-pl-session':identity.token,origin});
 client.on('error',()=>stream.destroy());socket.on('error',()=>stream.close());
 try{
  const [h]=await once(stream,'response');
  if(h[':status']!==200){stream.close();client.close();socket.destroy();return}
  ws.handleUpgrade(req,socket,head,peer=>{
   peers.add(peer);peer.on('close',()=>{peers.delete(peer);stream.close();client.close()});
   peer.on('error',()=>peer.close());peer.on('message',m=>{if(m.toString()==='ping')peer.send('pong')});
   let buf='';stream.setEncoding('utf8');
   stream.on('data',chunk=>{buf+=chunk;const lines=buf.split('\n');buf=lines.pop();
     for(const l of lines)if(l.length<1024&&peer.readyState===1)peer.send(l)});
   stream.on('error',()=>peer.close());stream.on('close',()=>peer.close());
  });
 }catch{client.close();socket.destroy()}
});
servers.push(server);
server.listen(port,'127.0.0.1');await once(server,'listening');
console.log(role,port);
}
try{
 for(const r of ['planner','admin','author','reviewA','reviewB','noWork','backup'])await open(r,47611+servers.length);
 process.once('SIGINT',stop);process.once('SIGTERM',stop);console.log('ready');setTimeout(stop,1500000).unref()
}catch(e){console.log('startup failed',e.name);process.exitCode=1;await stop()}
