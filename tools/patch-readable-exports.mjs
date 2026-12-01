// Patch only report export behavior into each environment's current deployment.
import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {gzipSync,gunzipSync} from 'node:zlib';
const [input,output]=process.argv.slice(2);
if(!input||!output)throw Error('Usage: node tools/patch-readable-exports.mjs modules.json output-directory');
const modules=JSON.parse(await readFile(input,'utf8')),before=modules['worker.mjs'];
const archivePattern=/const assetArchive = ("[A-Za-z0-9+/=]+");/;
const archive=archivePattern.exec(before);assert(archive,'Expected bundled static assets');
const assets=JSON.parse(gunzipSync(Buffer.from(JSON.parse(archive[1]),'base64'))),original=structuredClone(assets);
const replacements={
  'planner-export.js':'application/javascript; charset=utf-8',
  'planner-export.css':'text/css; charset=utf-8',
  'vendor/exceljs-4.4.0.min.js':'application/javascript; charset=utf-8',
  'vendor/exceljs-4.4.0.LICENSE.txt':'text/plain; charset=utf-8'
};
for(const [file,type]of Object.entries(replacements))assets['/'+file]={type,source:await readFile(new URL('../public/'+file,import.meta.url),'utf8')};
const html=assets['/planner.html'];assert(html?.source.includes('<head>'),'Planner HTML required');
assert(html.source.includes('>ส่งออกตาราง CSV</button>'),'Expected previous export button');
html.source=html.source.replace('<head>','<head>\n  <link rel="stylesheet" href="/planner-export.css">').replace('>ส่งออกตาราง CSV</button>','>ดาวน์โหลด Excel / CSV</button>');
assert.equal(html.source.replace('\n  <link rel="stylesheet" href="/planner-export.css">','').replace('>ดาวน์โหลด Excel / CSV</button>','>ส่งออกตาราง CSV</button>'),original['/planner.html'].source);
const previousReturn="    return json({ state: { [table]: table === 'pp' ? slice.directory.people : slice.state[table] } });";
assert.equal(before.split(previousReturn).length,2,'Expected one scoped export response');
const local=await readFile(new URL('../worker.mjs',import.meta.url),'utf8');
const start=local.indexOf('    const context = {',local.indexOf("if (method === 'GET' && ['/api/planner'"));
assert(start>=0,'Export mapping context implementation required');
const end=local.indexOf('\n  }',start),replacement=local.slice(start,end);
assert(replacement.includes('slice.directory?.people')&&replacement.includes('}, context });'),'Expected bounded mapping context');
modules['worker.mjs']=before.replace(previousReturn,replacement).replace(archivePattern,'const assetArchive = '+JSON.stringify(gzipSync(JSON.stringify(assets)).toString('base64'))+';');
assert.equal(modules['worker.mjs'].replace(archivePattern,'ASSETS').replace(replacement,previousReturn),before.replace(archivePattern,'ASSETS'),'Unrelated application code must remain unchanged');
const allowed=new Set(['/planner.html',...Object.keys(replacements).map(path=>'/'+path)]);
for(const [path,asset]of Object.entries(original))if(!allowed.has(path))assert.deepEqual(assets[path],asset,'Unrelated static asset changed: '+path);
await mkdir(output,{recursive:true});
for(const [file,source]of Object.entries(modules)){assert(/^[a-zA-Z0-9_-]+\.mjs$/.test(file));await writeFile(join(output,file),source);}
const manifest={unrelatedCodeUnchanged:true,unrelatedAssetsUnchanged:true,modules:Object.keys(modules),changedAssets:[...allowed]};
await writeFile(join(output,'export-release-manifest.json'),JSON.stringify(manifest,null,2));console.log(JSON.stringify(manifest));
