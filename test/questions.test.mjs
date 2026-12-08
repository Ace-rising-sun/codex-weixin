import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {QuestionQueue} from '../runtime/questions.mjs';
import {recoverTasks} from '../runtime/tasks.mjs';

const questions=[{id:'choice',header:'方案',question:'选择方案',options:[{label:'方案 A',description:'小范围调整'},{label:'方案 B',description:'完整调整'}],isOther:false},{id:'detail',header:'补充',question:'补充要求',isOther:true}];
function fixture(options={}){const job={},sent=[],responses=[],disk=[];let fail;
 const queue=new QuestionQueue({job,codex:{respond:(id,result)=>{if(options.failResponse)throw Error('closed');responses.push({id,result});}},deliver:async text=>{sent.push(text);if(options.failDelivery)throw Error('unknown');if(options.holdDelivery)await options.holdDelivery;},persist:async()=>disk.push(structuredClone(job)),changed:()=>{},failed:error=>{fail=error;},...options});
 return {job,sent,responses,disk,queue,error:()=>fail};}
const tick=()=>delay(5);
test('multiple questions collect exact choices and custom answers then submit once',async()=>{
 const f=fixture();await f.queue.enqueue({id:7,params:{questions}});await tick();
 const code=f.job.questions[0].code;assert.match(f.sent[0],/1\/2/);assert.equal(f.responses.length,0);
 assert.match(await f.queue.answer(code,'9'),/编号无效/);assert.equal(f.responses.length,0);
 assert.match(await f.queue.answer(code,'1'),/下一题/);assert.equal(f.responses.length,0);assert.match(f.sent[1],/2\/2/);assert.match(await f.queue.answer(code,'1'),/过期/);
 assert.match(await f.queue.answer(f.job.questions[0].code,'保留现有布局'),/已提交/);
 assert.deepEqual(JSON.parse(JSON.stringify(f.responses)),[{id:7,result:{answers:{choice:{answers:['方案 A']},detail:{answers:['保留现有布局']}}}}]);
 assert.equal(f.job.questions[0].status,'answered');assert.equal(f.disk.some(s=>s.questions[0].status==='submitting'),true);
 assert.match(await f.queue.answer(code,'1'),/过期/);assert.equal(f.responses.length,1);
});
test('parallel native requests, withdrawal and stop never reply to replacement questions',async()=>{
 const f=fixture();await f.queue.enqueue({id:7,params:{questions:[questions[0]]}});await f.queue.enqueue({id:8,params:{questions:[questions[0]]}});
 assert.equal(f.sent.length,1);await f.queue.resolved(7);assert.equal(f.responses.length,0);assert.equal(f.sent.length,2);
 await f.queue.close('stopped');assert.deepEqual(f.responses,[{id:8,result:{answers:{}}}]);assert.equal(f.job.questions[1].status,'stopped');
});
test('unknown delivery and response failures are not retried; secrets are never requested',async()=>{
 const f=fixture({failDelivery:true});await f.queue.enqueue({id:7,params:{questions}});await tick();assert.equal(f.job.questions[0].status,'delivery_unknown');assert.equal(f.sent.length,1);assert.deepEqual(f.responses,[{id:7,result:{answers:{}}}]);
 const g=fixture({failResponse:true});await g.queue.enqueue({id:8,params:{questions:[questions[0]]}});await g.queue.answer(g.job.questions[0].code,'1');assert.equal(g.job.questions[0].status,'response_unknown');assert.equal(g.responses.length,0);
 const h=fixture();await h.queue.enqueue({id:9,params:{questions:[{...questions[0],isSecret:true}]}});assert.equal(h.job.questions[0].status,'unsupported');assert.doesNotMatch(h.sent[0],/选择方案/);
});
test('an early answer wins over a delayed prompt acknowledgement and expiration submits no choices',async()=>{
 const held=Promise.withResolvers(),f=fixture({holdDelivery:held.promise});await f.queue.enqueue({id:7,params:{questions:[questions[0]]}});
 await f.queue.answer(f.job.questions[0].code,'2');held.resolve();await tick();assert.equal(f.job.questions[0].status,'answered');assert.equal(f.responses.length,1);
 const g=fixture({timeoutMs:20});await g.queue.enqueue({id:8,params:{questions}});await delay(35);assert.equal(g.job.questions[0].status,'expired');assert.deepEqual(g.responses,[{id:8,result:{answers:{}}}]);
});
test('restart clears pending questions and preserves uncertain answer submissions',()=>{
 const state={inbox:[{id:'a',accountKey:'k',status:'running',questions:[{status:'waiting'},{status:'submitting'}]}],outbox:[]};recoverTasks(state,'k');assert.deepEqual(state.inbox[0].questions.map(q=>q.status),['stopped','response_unknown']);
});
