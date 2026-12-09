import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,readFile,symlink} from 'node:fs/promises';
import {join} from 'node:path';
import {fixture} from './bridge-fixture.mjs';
import {testControl} from './support.mjs';
import {accountKey} from '../runtime/tasks.mjs';
import {workspaceIdentity,rememberedSession,retainWorkspaceHistory} from '../runtime/workspace-sessions.mjs';
const key=accountKey({owner:'owner',bot:'bot'});
const done=s=>!s.busy&&s.tasks[0]?.delivery==='sent';
async function task(f,text,count){await f.push(text);return f.until(s=>s.tasks.length===count&&done(s));}
async function register(f){const b=join(f.home,'second-project');await mkdir(b);assert.equal((await testControl(f.home,'save',{workspaces:[b]})).error,undefined);return b;}

test('A to B to A restores each selected thread and repeated selection never creates another one',{timeout:20000},async t=>{
 const f=await fixture(t),b=await register(f),a=await task(f,'first A',1);
 await f.command('/dir '+b,/下一条任务使用新会话/);const bb=await task(f,'first B',2);
 await f.command('/dir '+f.home,/已恢复会话/);assert.equal((await f.status()).activeThread,a.activeThread);
 const resumed=await task(f,'continue A',3);assert.equal(resumed.activeThread,a.activeThread);
 await f.command('/dir '+f.home,/已恢复会话/);await f.command('/dir '+b,/已恢复会话/);assert.equal((await f.status()).activeThread,bb.activeThread);
 const calls=await f.calls();assert.equal(calls.filter(c=>c.method==='thread/start').length,2);assert.deepEqual(calls.filter(c=>c.method==='turn/start').map(c=>c.params.threadId),[a.activeThread,bb.activeThread,a.activeThread]);
});

test('new resets only the selected workspace, including a pending new context across switching and restart',{timeout:25000},async t=>{
 const f=await fixture(t),b=await register(f),a=await task(f,'old A',1);await f.command('/dir '+b,/新会话/);const bb=await task(f,'old B',2);
 await f.command('/dir '+f.home,/已恢复会话/);await f.command('/new',/已开始新会话/);
 await f.command('/dir '+b,/已恢复会话/);assert.equal((await f.status()).activeThread,bb.activeThread);
 await f.command('/dir '+f.home,/下一条任务使用新会话/);assert.equal((await f.status()).activeThread,null);await f.restart();
 assert.equal((await f.status()).activeThread,null);const next=await task(f,'new A',3);assert.notEqual(next.activeThread,a.activeThread);
 await f.command('/dir '+b,/已恢复会话/);await f.command('/dir '+f.home,/已恢复会话/);assert.equal((await f.status()).activeThread,next.activeThread);
});

test('manual use changes the workspace default and new stays in that workspace even with a different configured directory',{timeout:25000},async t=>{
 const f=await fixture(t),b=await register(f),a=await task(f,'A1',1);await f.command('/new',/已开始新会话/);const a2=await task(f,'A2',2);
 await f.command('/dir '+b,/新会话/);await task(f,'B1',3);
 await f.command('/use '+a.activeThread,/已切换到/);assert.notEqual((await f.status()).settings.workspace,f.home);
 await f.command('/new',/已开始新会话/);await f.restart();const a3=await task(f,'A3',4);assert.equal(a3.currentWorkspace,f.home);assert.notEqual(a3.activeThread,a2.activeThread);
 await f.command('/use '+a.activeThread,/已切换到/);await f.command('/dir '+b,/已恢复会话/);await f.command('/dir '+f.home,/已恢复会话/);assert.equal((await f.status()).activeThread,a.activeThread);
});

test('desktop directory saves use the same restore policy and preserve the independent model and permissions',{timeout:20000},async t=>{
 const f=await fixture(t),b=await register(f),a=await task(f,'desktop A',1);
 let result=await testControl(f.home,'save',{workspace:b});assert.equal(result.activeThread,null);const bb=await task(f,'desktop B',2);
 result=await testControl(f.home,'save',{workspace:f.home});assert.equal(result.error,undefined);assert.equal(result.activeThread,a.activeThread);assert.equal(result.permissions.actual.workspace,f.home);
 assert.equal(result.settings.model,a.settings.model);assert.equal(result.settings.sandbox,a.settings.sandbox);assert.equal(result.settings.approvalsReviewer,a.settings.approvalsReviewer);
 await f.restart();assert.equal((await f.status()).activeThread,a.activeThread);await f.command('/dir '+b,/已恢复会话/);assert.equal((await f.status()).activeThread,bb.activeThread);
});

test('legacy history migrates the most recent own conversation; known broken pointers never silently fork',{timeout:20000},async t=>{
 const f=await fixture(t,{state:async home=>{const b=join(home,'second-project');await mkdir(b);return {cursor:'',seen:[],inbox:[],thread:'active-A',history:[{id:'active-A',title:'A',workspace:home},{id:'older-B',title:'older',workspace:b,updatedAt:100},{id:'recent-B',title:'recent',workspace:b,updatedAt:200},{id:'foreign-B',title:'foreign',workspace:b,updatedAt:999,accountKey:'other'}]};}});
 const b=join(f.home,'second-project');await f.command('/dir '+b,/已恢复会话：recent/);assert.equal((await f.status()).activeThread,'recent-B');assert.equal((await f.calls()).filter(c=>c.method==='thread/start').length,0);
 const g=await fixture(t,{state:async home=>{const b=join(home,'second-project');await mkdir(b);return {cursor:'',seen:[],inbox:[],thread:'active-A',history:[{id:'active-A',title:'A',workspace:home},{id:'dead-B',title:'busy B',workspace:b}],workspaceSessions:{[await workspaceIdentity(b)]:'dead-B'}};}});
 const before=await readFile(join(g.home,'settings.json'));await g.command('/dir '+join(g.home,'second-project'),/切换未完成.*占用/);assert.equal((await g.status()).activeThread,'active-A');assert.ok(before.equals(await readFile(join(g.home,'settings.json'))));
 assert.equal((await g.calls()).filter(c=>c.method==='thread/start').length,0);
 await g.command('/dir '+join(g.home,'second-project')+' --new',/下一条任务使用新会话/);assert.equal((await g.status()).activeThread,null);const fresh=await task(g,'explicit fresh B',1);assert.notEqual(fresh.activeThread,'dead-B');
});

test('pending work, slow delivery and collected materials keep their workspace until they can safely switch',{timeout:20000},async t=>{
 const f=await fixture(t,{holdResult:true}),b=await register(f);await f.push('result pending');const before=await f.until(s=>!s.current&&s.outboxPending>0);
 await f.command('/dir '+b,/等待执行、排队和结果回传/);assert.equal((await f.status()).activeThread,before.activeThread);await f.release();await f.until(done);
 await f.command('/collect',/开始收集/);await f.command('material',/已收集/);await f.command('/dir '+b,/提交或清空/);assert.equal((await f.status()).collection.messages,1);
 await f.command('/discard',/已清空/);await f.command('/collect',/开始收集/);await f.command('/dir '+b,/新会话/);await f.restart();assert.equal((await f.status()).collection,null);await task(f,'ordinary task',2);
});

test('directory aliases share a selection and another binding cannot access remembered conversations',{timeout:20000},async t=>{
 const f=await fixture(t),b=await register(f),a=await task(f,'A selection',1),alias=join(f.home,'alias-a');await symlink(f.home,alias,process.platform==='win32'?'junction':'dir');
 await testControl(f.home,'save',{workspaces:[b,alias]});await f.command('/dir '+b,/新会话/);await task(f,'B selection',2);await f.command('/dir '+alias,/已恢复会话/);assert.equal((await f.status()).activeThread,a.activeThread);
 await f.restart({token:'fixture-other',owner:'other-owner',bot:'other-bot'});assert.equal((await f.status()).history.length,0);
 const otherCommand=async(text,expected)=>{const before=(await f.sent()).length;await f.push(text,{sender:'other-owner'});await f.until(async()=> (await f.sent()).slice(before).some(m=>expected.test(m.item_list[0].text_item?.text||'')));};
 await otherCommand('/use '+a.activeThread,/未找到/);await otherCommand('/dir '+b,/下一条任务使用新会话/);assert.equal((await f.status()).activeThread,null);
});

test('remembered pointers reject missing, cross-account or wrong-directory threads and history retention protects workspace defaults',async t=>{
 const f=await fixture(t),b=await register(f),identity=await workspaceIdentity(b);
 for(const thread of [undefined,{id:'target',accountKey:'other',workspace:b},{id:'target',accountKey:key,workspace:f.home}])await assert.rejects(rememberedSession({thread:null,history:thread?[thread]:[],workspaceSessions:{[identity]:'target'}},key,b,f.home),/不可用|不属于/);
 const state={workspaceSessions:{saved:'old-default'},history:[...Array.from({length:200},(_,i)=>({id:'recent-'+i})),{id:'old-default'}]};retainWorkspaceHistory(state);assert.equal(state.history.length,200);assert.ok(state.history.some(h=>h.id==='old-default'));
});

test('an unconfirmed native restore preserves the old selection and never starts a substitute model task',{timeout:15000},async t=>{
 const f=await fixture(t,{state:async home=>{const b=join(home,'second-project');await mkdir(b);return {cursor:'',seen:[],inbox:[],thread:'active-A',history:[{id:'active-A',title:'A',workspace:home},{id:'exit-workspace-B',title:'B',workspace:b}],workspaceSessions:{[await workspaceIdentity(b)]:'exit-workspace-B'}};}});
 const before=await readFile(join(f.home,'settings.json'));await f.command('/dir '+join(f.home,'second-project'),/切换未完成/);assert.equal((await f.status()).activeThread,'active-A');assert.ok(before.equals(await readFile(join(f.home,'settings.json'))));
 assert.equal((await f.calls()).filter(c=>c.method==='thread/resume'&&c.params.threadId==='exit-workspace-B').length,1);assert.equal((await f.calls()).filter(c=>c.method==='thread/start'||c.method==='turn/start').length,0);
 const next=await task(f,'continue original',1);assert.equal(next.activeThread,'active-A');
});

test('durable active workspace wins over a newer default directory after restart, including a pending new conversation',{timeout:15000},async t=>{
 const f=await fixture(t,{state:async home=>{const b=join(home,'second-project');await mkdir(b);return {cursor:'',seen:[],inbox:[],thread:null,activeWorkspace:home,history:[{id:'older-A',title:'old A',workspace:home}],workspaceSessions:{[await workspaceIdentity(home)]:null}};}});
 const b=join(f.home,'second-project');
 // Simulate the two-file crash boundary: the new settings file exists, while
 // the atomic selection file still contains the old workspace and /new marker.
 const {writeFile}=await import('node:fs/promises');const settings=JSON.parse(await readFile(join(f.home,'settings.json'),'utf8'));await writeFile(join(f.home,'settings.json'),JSON.stringify({...settings,workspace:b}));
 await f.restart();const before=await f.status();assert.equal(before.settings.workspace,b);assert.equal(before.currentWorkspace,f.home);assert.equal(before.activeThread,null);
 const next=await task(f,'continue selected workspace',1);assert.equal(next.currentWorkspace,f.home);assert.notEqual(next.activeThread,'older-A');
 assert.equal((await f.calls()).filter(c=>c.method==='turn/start').at(-1).params.cwd,f.home);
});

test('a failed selection-file commit restores settings and active selection, pauses admission, and restarts on the old thread',{timeout:15000},async t=>{
 const f=await fixture(t,{failWorkspaceState:true}),b=await register(f),a=await task(f,'A before disk failure',1),before=await readFile(join(f.home,'settings.json'));
 const result=await testControl(f.home,'save',{workspace:b});assert.match(result.error,/本机状态保存失败/);assert.match(result.error,/消息接收已暂停/);
 const status=await f.status();assert.equal(status.connected,false);assert.equal(status.activeThread,a.activeThread);assert.equal(status.currentWorkspace,f.home);assert.equal(status.settings.workspace,a.settings.workspace);assert.ok(before.equals(await readFile(join(f.home,'settings.json'))));
 assert.equal((await f.disk()).thread,a.activeThread);assert.equal((await f.calls()).filter(c=>c.method==='thread/start').length,1);
 await f.restart();assert.equal((await f.status()).activeThread,a.activeThread);const next=await task(f,'continue A after restart',2);assert.equal(next.activeThread,a.activeThread);
});
