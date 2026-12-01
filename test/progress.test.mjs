import test from 'node:test';
import assert from 'node:assert/strict';
import { TypingIndicator, elapsedText, resultWithDuration } from '../runtime/progress.mjs';
import { recoverTasks } from '../runtime/tasks.mjs';
const tick = () => new Promise(resolve => setImmediate(resolve));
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
