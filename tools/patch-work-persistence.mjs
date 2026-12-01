import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {join} from 'node:path';
import {gzipSync,gunzipSync} from 'node:zlib';
import {createHash} from 'node:crypto';

const [input,output,baselineRef]=process.argv.slice(2);
assert(input&&output&&baselineRef,'Usage: node tools/patch-work-persistence.mjs deployed-modules.json output-directory baseline-git-ref');
const normalize=source=>source.replace(/\r\n/g,'\n').trimEnd();
const originalFile=path=>execFileSync('git',['show',baselineRef+':'+path],{encoding:'utf8'});
const modules=JSON.parse(await readFile(input,'utf8')),originalModules=structuredClone(modules);
const pattern=/const assetArchive = ("[A-Za-z0-9+/=]+");/;
const archive=pattern.exec(modules['worker.mjs']);assert(archive,'Bundled assets required');
const assets=JSON.parse(gunzipSync(Buffer.from(JSON.parse(archive[1]),'base64'))),before=structuredClone(assets);
assert.equal(normalize(assets['/planner-connection.js'].source),normalize(originalFile('public/planner-connection.js')),'Deployed persistence code diverged from inspected baseline');
assets['/planner-connection.js'].source=(await readFile(new URL('../public/planner-connection.js',import.meta.url),'utf8')).replace(/\r\n/g,'\n');

const prior=normalize(originalFile('public/planner.html'));
const current=normalize(await readFile(new URL('../public/planner.html',import.meta.url),'utf8'));
const section=(source,start,end)=>{const a=source.indexOf(start),b=source.indexOf(end,a);assert(a>=0&&b>a,'Missing Work section');return source.slice(a,b);};
const ranges=[['const syncST=','const ICO='],['function norm(','const jp='],['function openW(','const dayAt='],['function openTW(','function tmDay(']];
let html=assets['/planner.html'].source.replace(/\r\n/g,'\n');const originalHtml=html;
const reversals=[];
for(const [start,end]of ranges){
 const old=section(prior,start,end),replacement=section(current,start,end);
 assert.equal(html.split(old).length,2,'Deployed Work section diverged: '+start);
 html=html.replace(old,replacement);reversals.push([replacement,old]);
}
let restored=html;for(const [replacement,old]of reversals.reverse())restored=restored.replace(replacement,old);
assert.equal(restored,originalHtml,'Unrelated HTML changed');
assets['/planner.html'].source=html;

const allowed=new Set(['/planner.html','/planner-connection.js']);
for(const [path,asset]of Object.entries(before))if(!allowed.has(path))assert.deepEqual(assets[path],asset,'Unrelated asset changed: '+path);
modules['worker.mjs']=modules['worker.mjs'].replace(pattern,'const assetArchive = '+JSON.stringify(gzipSync(JSON.stringify(assets)).toString('base64'))+';');
assert.equal(modules['worker.mjs'].replace(pattern,'ARCHIVE'),originalModules['worker.mjs'].replace(pattern,'ARCHIVE'),'Worker logic changed');
for(const [name,source]of Object.entries(originalModules))if(name!=='worker.mjs')assert.equal(modules[name],source,'Unrelated module changed');
await mkdir(output,{recursive:true});
for(const [name,source]of Object.entries(modules)){assert(/^[a-zA-Z0-9_-]+\.mjs$/.test(name));await writeFile(join(output,name),source);}
const sha=source=>createHash('sha256').update(source).digest('hex');
const manifest={baselineRef,changedAssets:[...allowed],workerLogicUnchanged:true,otherModulesUnchanged:true,unrelatedAssetsUnchanged:true,modules:Object.keys(modules),assetHashes:Object.fromEntries([...allowed].map(path=>[path,{before:sha(before[path].source),after:sha(assets[path].source)}]))};
await writeFile(join(output,'persistence-release-manifest.json'),JSON.stringify(manifest,null,2));
console.log(JSON.stringify(manifest));
