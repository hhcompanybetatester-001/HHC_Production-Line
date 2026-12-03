// Combine exact reviewed component inputs into one transaction; the central
// release operator must append the verified next ledger receipt separately.
import { readFile,writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
const root=new URL('../../',import.meta.url);
const inputs=[
  ['phase041-parallel-closed-gate.sql','9a0b2b5811b778c0a194a2428cc257d61dd8b8947d10f5ab8e45e1dcab30b120'],
  ['hosted-parallel-engine-candidate-v2.sql','52746f48c5d84c55db92502b6017bebfcfa1c10586c4e37d1f27cdd5770ac084'],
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
