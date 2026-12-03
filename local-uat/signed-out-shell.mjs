// Synthetic signed-out shell only: this server cannot authenticate or mutate data.
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {dirname,extname,resolve,sep} from 'node:path';
import {fileURLToPath} from 'node:url';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'../public');
const driver=resolve(dirname(fileURLToPath(import.meta.url)),'../tests/fixtures/signin-locale-driver.js');
export function createSignedOutShell({testDriver=false}={}) {
  let postCount=0;
  const server=createServer(async(req,res)=>{
    try {
      const url=new URL(req.url,'http://127.0.0.1');
      if(req.method!=='GET'&&req.method!=='HEAD') {postCount++;res.writeHead(403,{'cache-control':'no-store'}).end();return;}
      if(url.pathname==='/api/me'){res.writeHead(401,{'content-type':'application/json','cache-control':'no-store'}).end('{"error":"sign_in_required"}');return;}
      if(url.pathname.startsWith('/api/')){res.writeHead(503,{'cache-control':'no-store'}).end();return;}
      let file;
      if(testDriver && url.pathname==='/__signin-locale-driver.js')file=driver;
      else {
        const path=url.pathname==='/'||testDriver&&url.pathname==='/__signin-locale-test'?'/index.html':url.pathname;
        file=resolve(root,'.'+path);
        if(!file.startsWith(root+sep)){res.writeHead(404).end();return;}
      }
      let body=await readFile(file);
      if(testDriver && url.pathname==='/__signin-locale-test')body=Buffer.from(body.toString('utf8').replace('</body>','<script src="/__signin-locale-driver.js"></script></body>'));
      const type={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.ico':'image/x-icon','.png':'image/png'}[extname(file)]??'application/octet-stream';
      res.writeHead(200,{'content-type':type,'cache-control':'no-store','content-security-policy':"default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"});
      res.end(req.method==='HEAD'?undefined:body);
    }catch{res.writeHead(404,{'cache-control':'no-store'}).end();}
  });
  return {server,postCount:()=>postCount};
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const port=Number(process.argv[2]??58110);
  if(port!==58110)throw Error('This synthetic shell is restricted to port 58110.');
  createSignedOutShell().server.listen(port,'127.0.0.1',()=>console.log('Synthetic signed-out shell ready on loopback; authentication is disabled.'));
}
