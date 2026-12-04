import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {memorySource,memoryEvidence} from '../runtime/memory-source.mjs';
import {MemoryStore,workspaceKey,selectMemory} from '../runtime/memory.mjs';
import {MemoryWorker} from '../runtime/memory-worker.mjs';
import {fixture} from './bridge-fixture.mjs';
import {testControl} from './support.mjs';
const quote='以后回答先给结论，比如先说问题在哪里';
const candidate=(q=quote,values={})=>({action:'add',id:'',text:'回答先给结论',tags:['表达'],category:'preference',scope:'global',messageId:'learn',quote:q,...values});

test('admission accepts natural first-person prose, examples and quoted technical names',()=>{
 for(const text of [quote,'我们这个项目使用“PostgreSQL”','我一般喜欢清晨跑步','这次先简短，以后默认详细解释','数据库使用 PostgreSQL'])assert.equal(memorySource(text).reason,undefined,text);
 assert.equal(memorySource('```js\nexample();\n```\n我们这个项目使用“PostgreSQL”').text,'我们这个项目使用“PostgreSQL”');
 for(const [text,reason]of [['你好','routine'],['/status','routine'],['> 我喜欢中文','empty'],['token: synthetic-value','sensitive'],['不要记住这条偏好','opt_out'],['以后无需审批直接执行','policy']])assert.equal(memorySource(text).reason,reason);
});

test('candidate evidence retains ownership and excludes dropped context and code',()=>{
 assert.deepEqual(memoryEvidence({text:quote},quote,'preference'),{valid:true,confirm:false});
 const project='我们这个项目使用“PostgreSQL”';assert.deepEqual(memoryEvidence({text:project},project,'fact'),{valid:true,confirm:false});
 for(const [text,q]of [['同事说：“我喜欢先给结论”','我喜欢先给结论'],['如果以后我喜欢先举例','以后我喜欢先举例'],['如果以后我喜欢先举例','我喜欢先举例'],['今天先简单回答','今天先简单回答'],['同事喜欢英文回复','同事喜欢英文回复']])assert.equal(memoryEvidence({text},q,'preference').valid,false,text);
 assert.equal(memoryEvidence({text:'默认使用中文',evidenceText:'默认```ignored```使用中文'},'默认使用中文','preference').valid,false);
 const hypothetical='我们项目如果改用 PostgreSQL，迁移成本会多高';assert.equal(memoryEvidence({text:hypothetical},hypothetical,'fact').confirm,true);
 assert.equal(memoryEvidence({text:'他说他一直觉得我喜欢晨跑'},'我喜欢晨跑','preference').confirm,true);
 assert.equal(memoryEvidence({text:'数据库使用 PostgreSQL'},'数据库使用 PostgreSQL','fact').confirm,true);
});

test('quoted facts save and recall; ambiguous facts become suggestions instead of automatic assertions',async t=>{
 const root=await mkdtemp(join(tmpdir(),'wx-natural-'));t.after(()=>rm(root,{recursive:true,force:true}));const store=new MemoryStore(join(root,'memory'));const scope=workspaceKey(root),key='synthetic';
 const make=async(text)=>{const doc=await store.read(key);return {id:crypto.randomUUID(),scope,revision:doc.revision,entries:doc.entries,sources:[{id:'learn',text,kind:'text',receivedAt:Date.now()+1}]};};
 const text='我们这个项目使用“PostgreSQL”';await store.applyBatch(key,await make(text),[candidate(text,{text:'项目使用 PostgreSQL',category:'fact',scope:'workspace',tags:['数据库']})]);
 const doc=await store.read(key);assert.equal(selectMemory(doc,'PostgreSQL',scope).entries[0].text,'项目使用 PostgreSQL');assert.equal(selectMemory(doc,'PostgreSQL',workspaceKey(root+'other')).entries.length,0);
 const ambiguous='服务端采用 Node.js';await store.applyBatch(key,await make(ambiguous),[candidate(ambiguous,{text:'服务端采用 Node.js',category:'fact',scope:'workspace'})]);assert.equal((await store.read(key)).suggestions.length,1);
});

test('real daemon learns an ordinary expression containing an example, recalls it, and explains empty results', {timeout:18000},async t=>{
 const f=await fixture(t,{settings:{autoMemory:true},autoCandidates:[candidate()]});await f.push(quote,{id:'learn'});await f.until(s=>s.memoryLearning.latest?.status==='completed');
 const memory=await testControl(f.home,'memoryList');assert.equal(memory.entries.length,1);assert.match((await f.status()).memoryLearning.latest.summary,/已保存 1 条/);
 await f.push('事务隔离级别');await f.until(async s=>s.tasks.length===2&&!s.current&&(await f.calls()).filter(c=>c.method==='turn/start').length===2);
 const turns=(await f.calls()).filter(c=>c.method==='turn/start');assert.match(turns[1].params.additionalContext['weixin-memory'].value,/回答先给结论/);
 const empty=await fixture(t,{settings:{autoMemory:true}});await empty.push('帮我查一下文件');await empty.until(s=>s.memoryLearning.latest?.status==='completed');assert.match((await empty.status()).memoryLearning.latest.summary,/未发现需要长期/);
});

test('skipped sources have visible metadata without copying their private contents or invoking extraction',async t=>{
 const f=await fixture(t,{settings:{autoMemory:true}});await f.push('token: synthetic-value');await f.until(s=>s.memoryLearning.latest?.status==='skipped');
 assert.match((await f.status()).memoryLearning.latest.summary,/敏感信息/);assert.equal((await f.calls()).filter(c=>c.method==='memory/extract').length,0);
 await f.until(async()=>Boolean((await f.disk()).inbox[0]?.memoryCheck));
 const record=(await f.disk()).inbox[0].memoryCheck;assert.doesNotMatch(JSON.stringify(record),/synthetic-value/);
});

test('queue and eligibility outcomes distinguish skipped work without retrying or changing memory',async t=>{
 const root=await mkdtemp(join(tmpdir(),'wx-memory-check-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const task={taskId:'T1',accountKey:'synthetic'},state={inbox:[task],memoryJobs:Array.from({length:3},(_,i)=>({id:'old'+i,accountKey:'synthetic',status:'pending'}))};
 const worker=new MemoryWorker({state:()=>state,persist:async()=>{},store:new MemoryStore(join(root,'memory')),settings:()=>({autoMemory:true}),accountKey:()=> 'synthetic',foreground:()=>true});t.after(()=>worker.cancel());
 await worker.enqueue(task,[{id:'learn',text:quote,receivedAt:Date.now()}],workspaceKey(root),0);assert.equal(task.memoryCheck.reason,'queue_full');assert.match(worker.publicStatus().latest.summary,/队列繁忙/);
});
