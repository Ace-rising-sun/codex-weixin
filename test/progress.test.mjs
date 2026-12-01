import test from 'node:test';
import assert from 'node:assert/strict';
import { TaskProgress, TypingIndicator, progressSummary, elapsedText, resultWithDuration } from '../runtime/progress.mjs';
import { recoverTasks } from '../runtime/tasks.mjs';
const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture(t, overrides = {}) {
  let now = 0, allowed = true;
  const sent = [], records = [], typing = [];
  const job = { id:'one',text:'总结报告',status:'running',stage:'executing',startedAt:0,createdAt:0,sender:'owner' };
  const progress = new TaskProgress({ job, client:{send:async(...args)=>sent.push(args)}, typing:{start:()=>typing.push('start'),stop:()=>typing.push('stop')}, context:()=> 'context', receipt:async()=>{}, persist:async()=>records.push(structuredClone(job)), maySend:()=>allowed,onError:()=>{},now:()=>now, ...overrides });
  t.after(()=>progress.close());
  return {job,progress,sent,records,typing,at:value=>{now=value;},disallow:()=>{allowed=false;}};
}

test('short tasks stay quiet, phase changes coalesce, unchanged phases get a sparse heartbeat', async t => {
  const f=fixture(t); f.progress.start(); f.at(19000);await f.progress.refresh();assert.equal(f.sent.length,0);
  f.progress.event('item/completed',{item:{type:'agentMessage',phase:'commentary',text:'已定位到问题，正在验证。'}});
  f.at(20000);await f.progress.refresh();assert.match(f.sent[0][2],/已定位到问题.*\n已处理 20 秒/);assert.equal(f.records[0].progress.status,'sending');assert.equal(f.job.progress.status,'accepted');
  f.progress.event('item/started',{item:{type:'webSearch',query:'private query'}});
  f.at(30000);await f.progress.refresh();assert.equal(f.sent.length,1);
  f.at(65000);await f.progress.refresh();assert.match(f.sent[1][2],/正在查询资料/);
  f.at(184999);await f.progress.refresh();assert.equal(f.sent.length,2);
  f.at(185000);await f.progress.refresh();assert.equal(f.sent.length,3);
  await f.progress.close();f.at(400000);await f.progress.refresh();assert.equal(f.sent.length,3);
});

test('reasoning, raw scripts, directives and final answers never become progress', async t => {
  const f=fixture(t);
  for(const method of ['item/reasoning/textDelta','item/commandExecution/outputDelta','item/agentMessage/delta'])f.progress.event(method,{delta:'private raw output'});
  f.progress.event('item/completed',{item:{type:'agentMessage',phase:'final_answer',text:'private final answer'}});
  f.progress.event('item/completed',{item:{type:'agentMessage',phase:'commentary',text:'```python\nsecret script'}});
  f.at(20000);await f.progress.refresh();assert.match(f.sent[0][2],/正在处理任务/);assert.doesNotMatch(f.sent[0][2],/private|secret/);
  assert.equal(progressSummary('WEIXIN_MEDIA: example'), '');
  assert.equal(progressSummary('import subprocess'), '');
  const summary=progressSummary('读取 /home/example/project 并验证 C:\\example\\project token=fixture-value https://example.test/?key=fixture-query');
  assert.doesNotMatch(summary,/fixture-value|fixture-query|example\\project|home\/example/);
  assert.ok(progressSummary('文字'.repeat(500)).length<=160);
});

test('progress failure is durable, not retried, and never changes execution status', async t => {
  for (const rejected of [false,true]) {
    let attempts=0; const f=fixture(t,{client:{send:async()=>{attempts++;throw Object.assign(Error('send failed'),{apiRejected:rejected});}}});
    f.at(20000);await f.progress.refresh();assert.equal(f.job.progress.status,rejected?'rejected':'unknown');
    f.at(200000);await f.progress.refresh();assert.equal(attempts,1);assert.equal(f.job.status,'running');
  }
});

test('slow progress coalesces and is cancelled before final delivery without blocking execution', async t => {
  let entered=false;
  const f=fixture(t,{client:{send:async(_a,_b,_c,{signal})=>{entered=true;await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));}}});
  f.at(20000);const pending=f.progress.refresh();await tick();assert.equal(entered,true);
  for(let i=0;i<20;i++)f.progress.refresh();assert.equal(f.records.filter(item=>item.progress.status==='sending').length,1);
  const finished=f.progress.close();await finished;await pending;
  assert.equal(f.job.progress.status,'unknown');assert.equal(f.job.status,'running');
});

test('closing during a slow receipt prevents a late progress send; account revocation also stops it', async t => {
  let release;const f=fixture(t,{receipt:()=>new Promise(resolve=>{release=resolve;})});
  f.at(20000);const pending=f.progress.refresh();await tick();const closed=f.progress.close();release();await closed;await pending;assert.equal(f.sent.length,0);
  const other=fixture(t);other.disallow();other.at(20000);await other.progress.refresh();assert.equal(other.sent.length,0);
});

test('approval pauses typing and does not send misleading execution heartbeats', async t => {
  const f=fixture(t);f.progress.start();f.job.stage='approval';f.at(20000);await f.progress.refresh();assert.equal(f.sent.length,0);assert.equal(f.typing.at(-1),'stop');
  f.job.stage='auto-review';await f.progress.refresh();assert.equal(f.sent.length,0);
  f.job.stage='executing';await f.progress.refresh();assert.equal(f.sent.length,1);assert.equal(f.typing.at(-1),'start');
});

test('typing cancellation is serialized before the next task; missing tickets and errors are optional', async () => {
  const events=[];let release;
  const indicator=new TypingIndicator();const a={},b={};const job={sender:'owner'};
  const client={typingTicket:async()=> 'ticket',setTyping:async(_user,_ticket,active)=>{events.push(active);if(active&&events.length===1)await new Promise(resolve=>{release=resolve;});}};
  indicator.start(a,client,job,()=> 'context');await tick();indicator.stop(a);indicator.start(b,client,job,()=> 'context');release();await indicator.queue;
  assert.deepEqual(events,[true,false,true]);indicator.stop(a);assert.equal(indicator.active.owner,b);indicator.stop(b);await indicator.queue;assert.deepEqual(events,[true,false,true,false]);assert.equal(indicator.pending,0);
  let calls=0;const empty=new TypingIndicator();empty.start(a,{typingTicket:async()=>'',setTyping:async()=>{calls++;}},job,()=> 'context');await empty.queue;empty.stop(a);await empty.queue;assert.equal(calls,0);
  const failed=new TypingIndicator();failed.start(a,{typingTicket:async()=>{throw Error('unavailable');}},job,()=> 'context');await failed.queue;failed.stop(a);await failed.queue;assert.equal(failed.pending,0);
});

test('duration is measured independently of queue wait and local commands stay concise', () => {
  assert.equal(elapsedText(3661000),'1 小时 1 分 1 秒');assert.equal(elapsedText(10),'不足 1 秒');
  assert.equal(resultWithDuration('完成',{threadId:'thread',createdAt:0,startedAt:25000,finishedAt:88000}),'完成\n\n⏱ 耗时：1 分 3 秒（另排队 25 秒）');
  assert.equal(resultWithDuration('额度',{createdAt:0,startedAt:0,finishedAt:100}),'额度');
});

test('restart marks an in-flight progress unknown without enqueuing replay or rerunning the task', () => {
  const state={inbox:[{id:'one',accountKey:'fixture',status:'running',progress:{status:'sending',text:'正在验证'}}],outbox:[]};recoverTasks(state,'fixture');
  assert.equal(state.inbox[0].progress.status,'unknown');assert.equal(state.inbox[0].status,'interrupted');assert.deepEqual(state.outbox,[]);
});
