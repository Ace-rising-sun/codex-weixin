import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { isCompactCommand } from '../runtime/compaction.mjs';
import {recoverTasks} from '../runtime/tasks.mjs';
import { fixture } from './bridge-fixture.mjs';
import { testControl } from './support.mjs';

async function seed(f) { await f.push('hello'); await f.until(s => !s.busy && s.tasks[0]?.delivery === 'sent'); return f.status(); }
const requests = async f => (await f.calls()).filter(c => c.method === 'thread/compact/start');

test('only explicit standalone compaction instructions are control operations', () => {
  for (const text of ['/compact','压缩当前会话','帮我压缩当前这轮会话','请把当前上下文压缩一下','压缩一下当前对话','压缩会话。']) assert.ok(isCompactCommand(text),text);
  for (const text of ['/compact extra','不要压缩当前会话','解释一下如何压缩会话','压缩图片','压缩一下','“压缩当前会话”','```\n/compact\n```','请压缩当前会话，然后发布代码']) assert.equal(isCompactCommand(text),false,text);
});

test('native compaction keeps the thread, memory, workspace and model and the next turn continues there', {timeout:15000}, async t => {
  const f=await fixture(t);
  await testControl(f.home,'memoryChange',{requestId:randomUUID(),action:'add',text:'回答先给结论',scope:'global',category:'preference',mode:'always',tags:[]});
  const before=await seed(f), memory=await testControl(f.home,'memoryList');
  await f.command('/compact',/正在压缩当前会话/);await f.until(s=>!s.busy&&s.tasks[0]?.delivery==='sent'&&s.tasks.length>=2);
  const after=await f.status();assert.equal(after.activeThread,before.activeThread);assert.equal(after.history.length,before.history.length);assert.deepEqual(after.settings,before.settings);
  assert.equal((await requests(f)).length,1);assert.equal((await requests(f))[0].params.threadId,before.activeThread);
  assert.equal((await f.calls()).filter(c=>c.method==='turn/start').length,1,'compaction must not be a model prompt asking for a summary');
  assert.deepEqual((await testControl(f.home,'memoryList')).entries,memory.entries);
  assert.equal((await f.disk()).inbox.at(-1).compaction.phase,'completed');
  assert.ok((await f.sent()).some(m=>m.item_list[0].text_item?.text.includes('当前会话上下文已压缩')));
  await f.push('continue');await f.until(s=>!s.busy&&s.tasks[0]?.delivery==='sent'&&s.tasks.length===3);
  assert.equal((await f.calls()).filter(c=>c.method==='turn/start').at(-1).params.threadId,before.activeThread);
});

test('RPC admission is not completion; duplicates are suppressed and steering mode queues new messages', {timeout:15000}, async t=>{
  const f=await fixture(t,{compactHold:true,settings:{messageMode:'steer'}});const before=await seed(f);
  await f.push('压缩当前会话',{id:'compact-one'});await f.until(async s=>s.tasks[0]?.stage==='compacting'&&(await requests(f)).length===1);
  assert.ok(!(await f.sent()).some(m=>m.item_list[0].text_item?.text.includes('当前会话上下文已压缩')));
  await f.push('压缩当前会话',{id:'compact-one'});await f.command('/compact',/正在压缩，不会重复/);
  await f.command('/status',/上下文压缩 进行中/);await f.command('/new',/等待/);
  const directory=join(f.home,'other');await mkdir(directory);
  assert.match((await testControl(f.home,'save',{workspace:directory})).error,/任务执行中/);
  assert.match((await testControl(f.home,'logout')).error,/任务结束/);
  await f.push('after compression');await f.until(s=>s.tasks.some(j=>j.status==='pending'));
  assert.equal((await f.calls()).filter(c=>c.method==='turn/steer').length,0);
  await f.release();await f.until(s=>!s.busy&&s.tasks[0]?.delivery==='sent'&&s.tasks.length>=2);
  assert.equal((await requests(f)).length,1);assert.equal((await f.status()).activeThread,before.activeThread);
  assert.equal((await f.calls()).filter(c=>c.method==='turn/start').at(-1).params.input[0].text,'after compression');
});

test('new conversations, collected material, active tasks and slow result delivery are handled without compacting', {timeout:20000}, async t=>{
  const f=await fixture(t);await f.command('/compact',/没有可压缩/);assert.equal((await requests(f)).length,0);
  await seed(f);await f.command('/collect',/开始收集/);await f.command('material',/已收集/);await f.command('/compact',/暂存材料/);assert.equal((await requests(f)).length,0);
  const g=await fixture(t,{holdTurn:true});await g.push('hold-active');await g.until(s=>s.current);await g.push('queued');await g.command('/compact',/等待执行、排队/);assert.equal((await requests(g)).length,0);await g.finishTurn('message-0');
  const h=await fixture(t,{holdResult:true});await h.push('hello');await h.until(s=>s.outboxPending>0&&!s.current);await h.command('/compact',/等待执行、排队和结果回传/);assert.equal((await requests(h)).length,0);await h.release();
});

test('explicit native failure, unsupported RPC and missing lifecycle evidence do not fake a successful summary', {timeout:20000}, async t=>{
  for(const [options,phase,expected] of [[{compactReject:true},'failed',/不支持原生会话压缩/],[{compactFail:true},'failed',/会话压缩失败/],[{compactNoItem:true,compactNoise:true},'unknown',/压缩结果未确认/],[{compactExit:true},'unknown',/压缩结果未确认/]]){
    const f=await fixture(t,options);const before=await seed(f);await f.push('/compact');await f.until(s=>!s.busy&&s.tasks[0]?.delivery==='sent'&&s.tasks.length>=2);
    assert.equal((await f.disk()).inbox.at(-1).compaction.phase,phase);assert.equal((await f.status()).activeThread,before.activeThread);
    assert.ok((await f.sent()).some(m=>expected.test(m.item_list[0].text_item?.text||'')));
    assert.equal((await requests(f)).length,1);assert.equal((await f.calls()).filter(c=>c.method==='turn/start').length,1);
  }
});

test('early lifecycle completion before the RPC reply is accepted exactly once', {timeout:10000},async t=>{
  const f=await fixture(t,{compactEarly:true});await seed(f);await f.push('/compact');await f.until(s=>!s.busy&&s.tasks[0]?.delivery==='sent'&&s.tasks.length>=2);
  assert.equal((await f.disk()).inbox.at(-1).compaction.phase,'completed');assert.equal((await requests(f)).length,1);
});

test('stopping compaction targets its native turn; stopping before a turn id reports uncertainty', {timeout:20000}, async t=>{
  for(const noStart of [false,true]){
    const f=await fixture(t,{compactHold:true,compactNoStart:noStart});await seed(f);await f.push('/compact');await f.until(async s=>s.tasks[0]?.stage==='compacting'&&(await requests(f)).length===1);
    await f.command('/stop',noStart?/未确认/:/请求停止/);await f.until(s=>!s.busy&&s.tasks[0]?.delivery==='sent'&&s.tasks.length>=2);
    const job=(await f.disk()).inbox.at(-1);assert.equal(job.compaction.phase,noStart?'unknown':'interrupted');
    assert.equal((await f.calls()).filter(c=>c.method==='turn/interrupt').length,noStart?0:1);
    await f.push('continue');await f.until(s=>!s.busy&&s.tasks[0]?.delivery==='sent'&&s.tasks[0]?.title==='continue');assert.equal((await requests(f)).length,1);
  }
});

test('restart records an unconfirmed compaction without replaying it and leaves results queryable', {timeout:15000},async t=>{
  const f=await fixture(t,{compactHold:true});const before=await seed(f);await f.push('/compact',{id:'compressed'});await f.until(async s=>s.tasks[0]?.stage==='compacting'&&(await requests(f)).length===1);
  const id=(await f.status()).tasks[0].taskId;await f.restart();await f.command('/status '+id,/压缩结果未确认/);await f.command('/result '+id,/后台重启/);
  assert.equal((await requests(f)).length,1);assert.equal((await f.status()).activeThread,before.activeThread);
  await f.push('/compact',{id:'compressed'});await f.command('/ping',/微信已连接/);assert.equal((await requests(f)).length,1);
});

test('only bound-owner standalone text can request compaction; attachments and voice do not trigger it', {timeout:15000},async t=>{
  const f=await fixture(t);await seed(f);
  await f.push('/compact',{sender:'stranger'});await f.until(s=>s.diagnostics.ignored>0);assert.equal((await requests(f)).length,0);
  await f.push('压缩当前会话',{raw:{message_type:1,message_id:'attachment-control',from_user_id:'owner',context_token:'fixture-context',item_list:[{type:1,text_item:{text:'压缩当前会话'}},{type:2}]}});
  await f.until(async()=> (await f.sent()).some(m=>m.item_list[0].text_item?.text.includes('压缩指令请单独发送文字')));
  await f.push('',{raw:{message_type:1,message_id:'voice-control',from_user_id:'owner',context_token:'fixture-context',item_list:[{type:3,voice_item:{text:'压缩当前会话'}}]}});
  await f.until(s=>!s.busy&&s.tasks[0]?.delivery==='sent'&&s.tasks.length===2);
  assert.equal((await requests(f)).length,0);assert.ok((await f.sent()).some(m=>m.item_list[0].text_item?.text.includes('语音不会自动触发')));
});


test('restart distinguishes definitely unsent compaction from an uncertain native submission',()=>{
 const key='synthetic-key',state={inbox:[{id:'a',taskId:'T12345678',accountKey:key,status:'running',operation:'compact',compaction:{phase:'prepared'}}],outbox:[]};
 recoverTasks(state,key);assert.equal(state.inbox[0].status,'interrupted');assert.equal(state.inbox[0].compaction.phase,'interrupted');assert.match(state.inbox[0].result,/尚未提交/);
});


test('compaction refreshes the selected independent model even when thread permissions were already cached',{timeout:15000},async t=>{
 const f=await fixture(t);const before=await seed(f);const saved=await testControl(f.home,'save',{model:'changed-model'});assert.equal(saved.error,undefined);
 await f.push('/compact');await f.until(s=>!s.busy&&s.tasks.length===2&&s.tasks[0]?.delivery==='sent');
 const calls=await f.calls(),index=calls.findIndex(c=>c.method==='thread/compact/start');
 const settings=calls.slice(0,index).filter(c=>c.method==='thread/settings/update').at(-1);
 assert.equal(settings.params.model,'changed-model');assert.equal(settings.params.threadId,before.activeThread);assert.equal((await f.status()).activeThread,before.activeThread);
});
