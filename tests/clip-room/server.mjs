import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {openRoom,Refusal} from './model.mjs';

const host='127.0.0.1', port=17565, origin='http://'+host+':'+port;
const files=new Map([['/',['index.html','text/html']],['/app.js',['app.js','text/javascript']],['/room.css',['room.css','text/css']]]);
const room=await openRoom();
let closing=false, timer;
async function shutdown() {
  if(closing) return;
  closing=true;
  clearTimeout(timer);
  server.close();
  try {
    const result=await room.close();
    console.log('CLOSED • in-memory only • unchanged synthetic memberships:',result.members);
  } catch { console.error('Membership verification failed'); process.exitCode=1; }
}
async function payload(req) {
  if(req.headers.origin!==origin || req.headers['x-trial']!=='clip' || req.headers['content-type']!=='application/json')
    throw new Refusal(403);
  const size=Number(req.headers['content-length']);
  if(!Number.isInteger(size) || size<2 || size>512) throw new Refusal(400);
  let body='';
  for await (const part of req) body+=part;
  try { return JSON.parse(body); } catch { throw new Refusal(400); }
}
const server=createServer({requestTimeout:5000,headersTimeout:5000,keepAliveTimeout:1500},async(req,res)=>{
  const send=(status,value,type='application/json')=>{
    res.writeHead(status,{'Content-Type':type+'; charset=utf-8','Cache-Control':'no-store',
      'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Cross-Origin-Resource-Policy':'same-origin',
      'Content-Security-Policy':"default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"});
    res.end(type==='application/json'?JSON.stringify(value):value);
  };
  try {
    if(closing) throw new Refusal(410);
    if(req.headers.host!==host+':'+port || (req.headers.origin && req.headers.origin!==origin))
      throw new Refusal(403);
    if(req.method==='GET' && files.has(req.url)) {
      const [path,type]=files.get(req.url);
      return send(200,await readFile(new URL(path,import.meta.url)),type);
    }
    if(req.method==='GET' && req.url==='/state') return send(200,await room.state());
    if(req.method==='POST' && req.url==='/act') return send(200,await room.act(await payload(req)));
    if(req.method==='POST' && req.url==='/close') {
      const data=await payload(req);
      if(data?.session!==(await room.state()).session) throw new Refusal(409);
      await shutdown();
      return send(process.exitCode?500:200,{closed:!process.exitCode});
    }
    throw new Refusal(404);
  } catch(e) {
    const status=e instanceof Refusal?e.status:500;
    send(status,{status});
    if(status===500) { console.error('Trial halted:',e.code||e.name); process.exitCode=1; await shutdown(); }
  }
});
server.on('error',async e=>{ console.error('Listener refused:',e.code); process.exitCode=1; await shutdown(); });
for(const signal of ['SIGINT','SIGTERM']) process.once(signal,shutdown);
server.listen(port,host,()=>{
  timer=setTimeout(shutdown,15*60*1000);
  console.log('READY '+origin+'/ • closes in 15 min • Ctrl+C to end');
});
