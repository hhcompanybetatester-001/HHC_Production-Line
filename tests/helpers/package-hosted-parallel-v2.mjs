// Combine exact reviewed component inputs into one transaction; the central
// release operator must append the verified next ledger receipt separately.
import { readFile,writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
const root=new URL('../../',import.meta.url);
const inputs=[
  ['phase041-parallel-closed-gate.sql','30f4d7e9af6dff5743c8d96a1deb2bba7832136364d2bdfaf46e8e9604fd74d6'],
  ['hosted-parallel-engine-candidate-v2.sql','63d8df42d1ba5ca51f844b4131b9ea21ebd29f1b38e0a61ea220e7a075b8e969'],
];
const parts=[];
for(const [name,expected] of inputs){
 const bytes=await readFile(new URL('release-candidates/'+name,root));
 if(createHash('sha256').update(bytes).digest('hex')!==expected)throw Error('input_hash_mismatch:'+name);
 let text=bytes.toString('utf8');
 if((text.match(/^begin;$/gm)??[]).length!==1||(text.match(/^commit;$/gm)??[]).length!==1)throw Error('transaction_shape:'+name);
 parts.push(text.replace(/^begin;\n/m,'').replace(/^commit;\s*$/m,''));
}
const output='-- REVIEW CANDIDATE ONLY; add verified append-only ledger receipt.\nbegin;\n'+parts.join('\n')+'\ncommit;\n';
await writeFile(new URL('release-candidates/hosted-parallel-engine-atomic-v2.sql',root),output);
console.log(createHash('sha256').update(output).digest('hex'));
