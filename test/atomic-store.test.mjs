import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rename,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {replaceFile} from '../runtime/store.mjs';
async function files(t){const dir=await mkdtemp(join(tmpdir(),'wx-atomic-'));t.after(()=>rm(dir,{recursive:true,force:true}));const old=join(dir,'current'),next=join(dir,'next');await writeFile(old,'original');await writeFile(next,'updated');return {old,next};}
test('transient destination locks preserve the old file until one atomic replacement succeeds',async t=>{
 const f=await files(t);let calls=0;await replaceFile(f.next,f.old,async(a,b)=>{if(++calls<3){assert.equal(await readFile(b,'utf8'),'original');throw Object.assign(Error('locked'),{code:'EPERM'});}await rename(a,b);});assert.equal(calls,3);assert.equal(await readFile(f.old,'utf8'),'updated');
});
test('permanent I/O failures preserve both files and are reported immediately',async t=>{
 const f=await files(t);let calls=0;await assert.rejects(replaceFile(f.next,f.old,async()=>{calls++;throw Object.assign(Error('disk error'),{code:'EIO'});}),/disk error/);assert.equal(calls,1);assert.equal(await readFile(f.old,'utf8'),'original');assert.equal(await readFile(f.next,'utf8'),'updated');
});
test('persistent destination locks have bounded retries and never remove the original',async t=>{
 const f=await files(t);let calls=0;await assert.rejects(replaceFile(f.next,f.old,async()=>{calls++;throw Object.assign(Error('still locked'),{code:'EPERM'});}),/still locked/);assert.equal(calls,6);assert.equal(await readFile(f.old,'utf8'),'original');assert.equal(await readFile(f.next,'utf8'),'updated');
});
