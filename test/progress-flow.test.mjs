import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture } from './bridge-fixture.mjs';
const text=m=>m.item_list[0]?.text_item?.text||'';
const finished=s=>!s.busy&&s.tasks[0]?.delivery==='sent';

test('short real daemon jobs show typing, preserve complete results, and do not push progress', {timeout:15000}, async t=>{
  const f=await fixture(t);await f.push('short');await f.until(finished);
  await f.until(async()=> (await f.activity()).some(e=>e.method==='sendtyping'&&e.body.status===2));
  const sent=(await f.sent()).map(text);assert.equal(sent.filter(s=>s.startsWith('处理中 ·')).length,0);assert.match(sent.find(s=>s.startsWith('first answer')),/second answer\n\n⏱ 耗时/);
  const activity=await f.activity();assert.ok(activity.some(e=>e.method==='sendtyping'&&e.body.status===1));assert.equal(activity.filter(e=>e.method==='getconfig').length,1);
  await f.restart();await f.command('/status',/微信已连接/);assert.equal((await f.calls()).filter(e=>e.method==='turn/start').length,1);
});

test('final-only mode suppresses optional typing and progress without suppressing receipt or result', {timeout:12000}, async t=>{
  const f=await fixture(t,{settings:{progressMode:'final'}});await f.push('quiet');await f.until(finished);
  assert.deepEqual(await f.activity(),[]);const sent=(await f.sent()).map(text);assert.ok(sent.some(s=>s.startsWith('已接收')));assert.ok(sent.some(s=>s.includes('⏱ 耗时')));
});

test('long daemon progress is public, completion cancels its slow send and next queued task still runs', {timeout:40000}, async t=>{
  const f=await fixture(t,{holdTurn:true,progressEvents:true,holdProgress:true});await f.push('hold-first',{id:'original'});
  await f.until(async s=>s.current&&(await f.calls()).some(call=>call.method==='turn/start'));
  await delay(20500);
  await f.until(async()=> (await f.sent()).some(m=>text(m).startsWith('处理中 ·')));
  const summary=(await f.sent()).map(text).find(s=>s.startsWith('处理中 ·'));assert.match(summary,/已定位到问题/);assert.doesNotMatch(summary,/hidden progress/);
  await f.push('next');await f.finishTurn('original');const done=await f.until(s=>s.tasks.length===2&&finished(s));
  assert.ok(done.tasks.every(task=>task.status==='completed'));
  assert.equal(done.tasks[0].title,'next');assert.equal(done.tasks[0].status,'completed');
  const calls=(await f.calls()).filter(call=>call.method==='turn/start');assert.equal(calls.length,2);
  await f.restart();await f.until(s=>!s.busy);assert.equal((await f.calls()).filter(call=>call.method==='turn/start').length,2);
  assert.equal((await f.sent()).map(text).filter(s=>s.startsWith('处理中 ·')).length,1);
});
