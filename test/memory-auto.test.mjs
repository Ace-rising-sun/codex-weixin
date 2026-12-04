import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore, selectMemory, workspaceKey } from '../runtime/memory.mjs';
import { accountKey } from '../runtime/tasks.mjs';
import { fixture } from './bridge-fixture.mjs';
import { testControl } from './support.mjs';

const key = accountKey({owner:'synthetic',bot:'synthetic'});
const quote = '以后解释代码先举例，再说明原理。';
const candidate = (overrides={}) => ({action:'add',id:'',text:'解释代码先举例，再说明原理',tags:['表达'],category:'preference',scope:'global',messageId:'source',quote,...overrides});
async function setup(t,capacity=100) {
  const root=await mkdtemp(join(tmpdir(),'wx-auto-memory-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const store=new MemoryStore(join(root,'memory'),capacity);
  const batch=async(overrides={})=>{const doc=await store.read(key);return {id:crypto.randomUUID(),revision:doc.revision,scope:workspaceKey(root),entries:doc.entries,sources:[{id:'source',text:quote,kind:'text',taskId:'TSYNTH',receivedAt:Math.max(Date.now(),(doc.blockBefore||0)+1)}],...overrides};};
  return {root,store,batch};
}

test('automatic preferences are durable, idempotent, recalled without matching words, and undoable',async t=>{
 const {store,batch}=await setup(t);const input=await batch();
 assert.deepEqual(await store.applyBatch(key,input,[candidate()]),{saved:1,suggested:0});
 const doc=await store.read(key);assert.equal(doc.version,2);assert.equal(doc.entries[0].origin,'auto');
 assert.equal(selectMemory(doc,'事务隔离级别有哪些').entries[0].id,'M0001');
 assert.equal((await store.applyBatch(key,input,[candidate()])).replayed,true);
 await store.change(key,'undo',{action:'undo',id:doc.changes[0].id});
 assert.equal((await store.read(key)).entries.length,0);
 assert.equal((await store.applyBatch(key,input,[candidate()])).replayed,true);
});

test('manual edits and deletions invalidate in-flight candidates; stale undo cannot overwrite manual changes',async t=>{
 const {store,batch}=await setup(t);await store.applyBatch(key,await batch(),[candidate()]);
 let doc=await store.read(key);const undo=doc.changes[0].id;const pending=await batch();
 await store.change(key,'manual',{action:'update',id:'M0001',text:'以我手动修改为准'});
 assert.equal((await store.applyBatch(key,pending,[candidate({action:'update',id:'M0001',text:'旧结果'})])).stale,true);
 await assert.rejects(store.change(key,'old-undo',{action:'undo',id:undo}),/不能覆盖/);
 const old=await batch();await store.change(key,'delete',{action:'delete',id:'M0001'});
 assert.equal((await store.applyBatch(key,old,[candidate()])).stale,true);
 doc=await store.read(key);assert.equal(doc.entries.length,0);assert.equal(doc.changes.length,0);
 assert.doesNotMatch(JSON.stringify(doc),/以我手动修改为准|解释代码先举例/);
});

test('automatic updates preserve ids; manual conflicts and voice facts become bounded suggestions',async t=>{
 const {store,batch}=await setup(t);
 await store.applyBatch(key,await batch(),[candidate()]);
 await store.applyBatch(key,await batch(),[candidate({action:'update',id:'M0001',text:'先举例，然后解释'})]);
 let doc=await store.read(key);assert.equal(doc.entries[0].revision,2);assert.equal(doc.entries[0].id,'M0001');
 await store.change(key,'pin',{action:'update',id:'M0001',text:'手动偏好'});
 const input=await batch();await store.applyBatch(key,input,[candidate({action:'update',id:'M0001'})]);
 doc=await store.read(key);assert.equal(doc.entries[0].text,'手动偏好');assert.equal(doc.suggestions.length,1);
 await store.change(key,'accept',{action:'accept',id:doc.suggestions[0].id});
 doc=await store.read(key);assert.equal(doc.entries[0].text,candidate().text);assert.equal(doc.entries[0].origin,'manual');
 const voice=await batch();voice.sources[0].kind='voice';
 await store.applyBatch(key,voice,[candidate({text:'语音中的新偏好'})]);doc=await store.read(key);assert.equal(doc.entries.length,1);assert.equal(doc.suggestions.length,1);
 await store.change(key,'dismiss',{action:'dismiss',id:doc.suggestions[0].id});assert.equal((await store.read(key)).suggestions.length,0);
});

test('workspace facts are filtered before ranking while global manual entries remain effective',async t=>{
 const {root,store,batch}=await setup(t);await store.change(key,'manual',{action:'add',text:'手动固定偏好',mode:'always'});
 const quote='这个项目已经改用 PostgreSQL 数据库。';const input=await batch();input.sources[0].text=quote;
 await store.applyBatch(key,input,[candidate({text:'项目采用 PostgreSQL',category:'fact',scope:'workspace',tags:['数据库'],quote})]);
 const doc=await store.read(key);
 assert.deepEqual(selectMemory(doc,'数据库',workspaceKey(root)).entries.map(entry=>entry.id),['M0001','M0002']);
 assert.deepEqual(selectMemory(doc,'数据库',workspaceKey(root+'-other')).entries.map(entry=>entry.id),['M0001']);
});

test('evidence, temporary/quoted/secret statements and invalid targets are rejected transactionally',async t=>{
 const {store,batch}=await setup(t);
 for(const text of ['今天先不跑测试','如果以后我喜欢先举例','他说以后讲代码先举例','同事喜欢只看英文，请点评这种习惯。','> 以后讲代码先举例','以后使用 token: abcdefghijklmnopqrstuvwxyz']){
  const input=await batch();input.sources[0].text=text;
  await assert.rejects(store.applyBatch(key,input,[candidate({quote:text})]),/原话依据/);
 }
 const project=await batch();project.sources[0].text='我们项目以后回复都用英文。';
 await assert.rejects(store.applyBatch(key,project,[candidate({quote:project.sources[0].text})]),/范围不明确|原话依据/);
 await assert.rejects(store.applyBatch(key,await batch(),[candidate({quote:'不存在的原话'})]),/原话依据/);
 await assert.rejects(store.applyBatch(key,await batch(),[candidate({action:'update',id:'M9999'})]),/目标/);
 await assert.rejects(store.applyBatch(key,await batch(),[candidate(),candidate({messageId:'foreign'})]),/原话依据/);
 assert.equal((await store.read(key)).entries.length,0);
});

test('v1 is read without mutation and backed up before v2 writes; both backup formats restore',async t=>{
 const {root,store}=await setup(t);await mkdir(store.directory);
 const legacy={version:1,accountKey:key,nextId:2,entries:[{id:'M0001',text:'legacy',mode:'relevant',tags:[],updatedAt:1}],operations:[]};
 const file=join(store.directory,key+'.json');const bytes=JSON.stringify(legacy);await writeFile(file,bytes);
 const doc=await store.read(key);assert.equal(doc.entries[0].origin,'manual');assert.equal(doc.entries[0].scope,'global');assert.equal(await readFile(file,'utf8'),bytes);
 await store.change(key,'upgrade',{action:'add',text:'new'});
 assert.equal(await readFile(join(store.directory,key+'.v1-backup.json'),'utf8'),bytes);
 assert.equal(JSON.parse(await readFile(file,'utf8')).version,2);
 const other=new MemoryStore(join(root,'restored'));
 await other.change(key,'restore-v1',{action:'restore',document:JSON.stringify(legacy)});
 assert.equal((await other.read(key)).entries[0].id,'M0001');
 await other.change(key,'restore-v2',{action:'restore',document:JSON.stringify(await store.read(key))});
 assert.equal((await other.read(key)).entries.length,2);
});

test('capacity reductions preserve entries and automatic processing never evicts manual memory',async t=>{
 const {store,batch}=await setup(t,1);await store.change(key,'one',{action:'add',text:'keep manual'});
 const result=await store.applyBatch(key,await batch(),[candidate()]);assert.equal(result.saved,0);
 assert.equal((await store.read(key)).entries[0].text,'keep manual');
});

test('background model extraction saves a preference and exposes its source through native tools', {timeout:15000},async t=>{
 const f=await fixture(t,{settings:{autoMemory:true},autoCandidates:[candidate({messageId:'learn'})]});
 await f.push(quote,{id:'learn'});
 await f.until(s=>s.memoryLearning.latest?.status==='completed');
 const doc=await testControl(f.home,'memoryList');assert.equal(doc.entries.length,1);assert.equal(doc.entries[0].evidence[0].messageId,'learn');
 await f.push('事务隔离级别有哪些');await f.until(s=>s.tasks.length===2&&!s.busy);
 const calls=(await f.calls()).filter(call=>call.method==='turn/start');
 assert.match(calls[1].params.additionalContext['weixin-memory'].value,/解释代码先举例/);
 await f.command('/memory changes',/C[0-9A-F]{12}/);
});

test('new foreground work preempts a slow extractor without waiting or changing memory', {timeout:15000},async t=>{
 const f=await fixture(t,{holdAuto:true,settings:{autoMemory:true},autoCandidates:[candidate({messageId:'learn'})]});
 await f.push(quote,{id:'learn'});await f.until(s=>s.memoryLearning.active);
 await f.push('ordinary foreground');
 await f.until(s=>s.tasks.length===2&&s.tasks[0].status==='completed'&&!s.current);
 assert.equal((await testControl(f.home,'memoryList')).entries.length,0);
 assert.equal((await f.calls()).filter(call=>call.method==='turn/start').length,2);
 await f.until(async()=>{const state=await f.disk();return state.memoryJobs.find(job=>job.id===state.inbox.find(task=>task.id==='learn').taskId)?.status==='cancelled';});
});

test('disable and workspace changes cancel extraction and prevent late commits', {timeout:15000},async t=>{
 const f=await fixture(t,{holdAuto:true,settings:{autoMemory:true},autoCandidates:[candidate({messageId:'learn'})]});
 await f.push(quote,{id:'learn'});await f.until(s=>s.memoryLearning.active);
 const response=await testControl(f.home,'save',{autoMemory:false});assert.equal(response.settings.autoMemory,false);
 await f.release();assert.equal((await testControl(f.home,'memoryList')).entries.length,0);
 assert.equal((await f.status()).memoryLearning.active,false);
});

test('restart never resubmits an extraction whose result was unknown', {timeout:15000},async t=>{
 const f=await fixture(t,{holdAuto:true,settings:{autoMemory:true},autoCandidates:[candidate({messageId:'learn'})]});
 await f.push(quote,{id:'learn'});await f.until(async s=>s.memoryLearning.active&&(await f.calls()).filter(call=>call.method==='memory/extract').length===1);
 const count=(await f.calls()).filter(call=>call.method==='memory/extract').length;
 await f.restart();await f.command('/ping',/微信已连接/);
 assert.equal((await f.status()).memoryLearning.latest.status,'unknown');
 assert.equal((await f.calls()).filter(call=>call.method==='memory/extract').length,count);
});

test('accepting a conflict preserves manual pinning and evidence; later editing clears stale evidence',async t=>{
 const {store,batch}=await setup(t);await store.change(key,'pin',{action:'add',text:'手动常驻',mode:'always'});
 await store.applyBatch(key,await batch(),[candidate({action:'update',id:'M0001'})]);
 let doc=await store.read(key);assert.equal(doc.suggestions[0].operation.mode,'always');
 await store.change(key,'accept',{action:'accept',id:doc.suggestions[0].id});
 doc=await store.read(key);assert.equal(doc.entries[0].mode,'always');assert.equal(doc.entries[0].evidence[0].quote,quote);
 await store.change(key,'edit',{action:'update',id:'M0001',text:'新的手动偏好'});
 assert.equal((await store.read(key)).entries[0].evidence,undefined);
});

test('cancellation is rechecked inside the serial commit and does not alter the memory file',async t=>{
 const {store,batch}=await setup(t);const input=await batch();
 assert.equal((await store.applyBatch(key,input,[candidate()],()=>false)).stale,true);
 assert.equal((await store.read(key)).entries.length,0);
});

test('old settings forms cannot move workspace memory after the active conversation changes', {timeout:15000},async t=>{
 const f=await fixture(t,{state:home=>({cursor:'',seen:[],inbox:[],history:[{id:'thread-b',title:'B',workspace:home+'-b'}],thread:null})});
 await mkdir(f.home+'-b');t.after(()=>rm(f.home+'-b',{recursive:true,force:true}));
 const before=await testControl(f.home,'memoryList');
 await testControl(f.home,'memoryChange',{requestId:crypto.randomUUID(),action:'add',text:'A项目采用 PostgreSQL',scope:'workspace',expectedWorkspace:before.scope});
 const entry=(await testControl(f.home,'memoryList')).entries[0];
 await f.command('/use thread-b',/已切换到/);
 const response=await testControl(f.home,'memoryChange',{requestId:crypto.randomUUID(),action:'update',id:entry.id,expectedRevision:entry.revision,scope:'workspace',expectedWorkspace:before.scope,text:'旧表单的内容'});
 assert.match(response.error,/工作区已切换/);
 assert.equal((await testControl(f.home,'memoryList')).entries.length,0);
});

test('voice suggestions require explicit acceptance and remain within their original workspace', {timeout:15000},async t=>{
 const f=await fixture(t,{settings:{autoMemory:true},autoCandidates:[candidate({messageId:'voice'})]});
 await f.push('',{raw:{message_type:1,message_id:'voice',from_user_id:'owner',context_token:'fixture-context',item_list:[{type:3,voice_item:{text:quote}}]}});
 await f.until(s=>s.memoryLearning.latest?.status==='completed');
 let memory=await testControl(f.home,'memoryList');assert.equal(memory.entries.length,0);assert.equal(memory.suggestions.length,1);
 await f.command('/memory accept '+memory.suggestions[0].id,/已记住/);
 memory=await testControl(f.home,'memoryList');assert.equal(memory.entries.length,1);assert.equal(memory.entries[0].origin,'manual');
});

test('prepared extraction recovery only repeats the idempotent local commit and never re-infers',async t=>{
 const {store,batch}=await setup(t);const input=await batch();await store.applyBatch(key,input,[candidate()]);
 const {MemoryWorker}=await import('../runtime/memory-worker.mjs');
 const state={memoryJobs:[{id:'TSYNTH',accountKey:key,status:'prepared',createdAt:Date.now(),batch:input,candidates:[candidate()]}]};
 let extracted=0;
 const worker=new MemoryWorker({state:()=>state,persist:async()=>{},store,settings:()=>({autoMemory:true}),accountKey:()=>key,foreground:()=>false,executable:()=>'',connection:async()=>({}),extract:async()=>{extracted++;throw Error('must not infer');}});
 t.after(()=>worker.cancel());await worker.drain();
 assert.equal(state.memoryJobs[0].status,'completed');assert.equal(extracted,0);assert.equal((await store.read(key)).entries.length,1);
});

test('provider reuse keeps credentials out of argv and rejects unsupported routes before inference',async()=>{
 const {memoryConnection}=await import('../runtime/memory-extractor.mjs');
 const result=memoryConnection({model_provider:'custom',model_providers:{custom:{name:'synthetic',base_url:'http://127.0.0.1:8765/v1',wire_api:'responses',requires_openai_auth:false,http_headers:{Authorization:'synthetic-header-secret'}}}});
 assert.doesNotMatch(result.args.join(' '),/synthetic-header-secret/);
 assert.equal(result.env.WX_MEMORY_HEADER_0,'synthetic-header-secret');
 assert.match(result.args.join(' '),/request_max_retries.*0/);
 assert.throws(()=>memoryConnection({model_provider:'missing'}),/不支持/);
 assert.throws(()=>memoryConnection({model_provider:'custom',model_providers:{custom:{base_url:'https://example.invalid/api?key=synthetic'}}}),/凭证参数/);
});

test('native memory settings declare automatic mode, scoped writes and conflict management', {timeout:10000},async t=>{
 const f=await fixture(t);assert.equal((await f.status()).settings.autoMemory,false);
 const {spawn}=await import('node:child_process');const {createInterface}=await import('node:readline');const {fileURLToPath}=await import('node:url');
 const child=spawn(process.execPath,[fileURLToPath(new URL('../runtime/settings.mjs',import.meta.url))],{env:{...process.env,CODEX_WEIXIN_HOME:f.home},stdio:['pipe','pipe','ignore']});t.after(()=>child.kill());
 let id=0;const pending=new Map();createInterface({input:child.stdout}).on('line',line=>{const message=JSON.parse(line);pending.get(message.id)?.(message.result);});
 const call=(method,params={})=>new Promise(resolve=>{const key=++id;pending.set(key,resolve);child.stdin.write(JSON.stringify({id:key,method,params})+'\n');});
 const tools=(await call('tools/list')).tools;
 assert.equal(tools.find(tool=>tool.name==='weixin.settings.save').inputSchema.properties.autoMemory.type,'boolean');
 assert.ok(tools.find(tool=>tool.name==='weixin.memory.change').inputSchema.properties.action.enum.includes('undo'));
 const page=(await call('resources/read',{uri:'ui://codex-weixin/settings'})).contents[0].text;
 for(const selector of ['auto-memory','memory-scope','memory-suggestions','memory-changes'])assert.ok(page.includes('id="'+selector+'"'));
});

test('explicit voice memory commands are not inferred again by the automatic worker', {timeout:15000},async t=>{
 const f=await fixture(t,{settings:{autoMemory:true}});
 await f.push('',{raw:{message_type:1,message_id:'voice-explicit',from_user_id:'owner',context_token:'fixture-context',item_list:[{type:3,voice_item:{text:'记住：我喜欢中文回复'}}]}});
 await f.until(s=>s.tasks.length===1&&!s.busy);
 assert.equal((await f.status()).memoryLearning.latest,null);
 assert.equal((await testControl(f.home,'memoryList')).suggestions.length,0);
 assert.equal((await f.calls()).filter(call=>call.method==='memory/extract').length,0);
});

test('preference recall reserves slots for relevant facts and exposes workspace precedence within the budget',()=>{
 const scope=workspaceKey('/synthetic-workspace');
 const entries=Array.from({length:8},(_,i)=>({id:'M'+String(i+1).padStart(4,'0'),text:'通用偏好'+i,tags:[],mode:'relevant',scope:'global',category:'preference',updatedAt:i}));
 entries.push({id:'M0010',text:'工作区用英文回复',tags:[],mode:'relevant',scope,category:'preference',updatedAt:0});
 entries.push({id:'M0011',text:'数据库使用 PostgreSQL',tags:['数据库'],mode:'relevant',scope,category:'fact',updatedAt:0});
 const chosen=selectMemory({entries},'数据库',scope);
 assert.equal(chosen.entries[0].id,'M0010');assert.equal(chosen.entries.filter(e=>e.category==='preference').length,2);assert.ok(chosen.entries.some(e=>e.id==='M0011'));assert.ok(chosen.characters<=1200);
});

test('extractor preserves Windows startup variable casing while excluding unrelated secrets',async t=>{
 const root=await mkdtemp(join(tmpdir(),'wx-extractor-env-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const original={Path:process.env.Path,ComSpec:process.env.ComSpec,WX_UNRELATED_SECRET:process.env.WX_UNRELATED_SECRET};
 process.env.Path='synthetic-path';process.env.ComSpec='synthetic-command';process.env.WX_UNRELATED_SECRET='synthetic-private';
 t.after(()=>{for(const [name,value] of Object.entries(original)){if(value===undefined)delete process.env[name];else process.env[name]=value;}});
 const executable=join(root,'extractor.cjs');
 await writeFile(executable,`process.stdin.resume();process.stdin.on('end',()=>console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({candidates:[{text:JSON.stringify({path:process.env.Path,comspec:process.env.ComSpec,unrelated:Boolean(process.env.WX_UNRELATED_SECRET)})}]})}})));`);
 const {extractMemory}=await import('../runtime/memory-extractor.mjs');
 const candidates=await extractMemory({executable,model:'synthetic',connection:{model_provider:'openai'},batch:{sources:[],entries:[]},signal:new AbortController().signal});
 assert.deepEqual(JSON.parse(candidates[0].text),{path:'synthetic-path',comspec:'synthetic-command',unrelated:false});
});
