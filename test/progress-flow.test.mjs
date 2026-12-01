import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture } from './bridge-fixture.mjs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { testControl } from './support.mjs';
const text=m=>m.item_list[0]?.text_item?.text||'';
const finished=s=>!s.busy&&s.tasks[0]?.delivery==='sent';

test('short jobs show typing, keep the complete result and duration, with no stage messages', {timeout:15000}, async t=>{
  const f=await fixture(t);await f.push('short');await f.until(finished);
  await f.until(async()=> (await f.activity()).some(e=>e.method==='sendtyping'&&e.body.status===2));
  const sent=(await f.sent()).map(text);assert.equal(sent.length,2);assert.ok(sent[0].startsWith('已接收'));assert.match(sent[1],/first answer\n\nsecond answer\n\n⏱ 耗时/);
  const activity=await f.activity();assert.ok(activity.some(e=>e.method==='sendtyping'&&e.body.status===1));assert.equal(activity.filter(e=>e.method==='getconfig').length,1);
  await f.restart();await f.command('/status',/微信已连接/);assert.equal((await f.calls()).filter(e=>e.method==='turn/start').length,1);
});

test('old progress preferences are retired without disabling typing or exposing a new setting', {timeout:15000}, async t=>{
  for(const progressMode of ['concise','final']){
    const f=await fixture(t,{settings:{progressMode}});await f.push('quiet');const done=await f.until(finished);
    assert.equal(Object.hasOwn(done.settings,'progressMode'),false);assert.equal(Object.hasOwn(done.settings,'typingIndicator'),false);
    assert.ok((await f.activity()).some(e=>e.method==='sendtyping'&&e.body.status===1));
    const saved=await testControl(f.home,'save',{persona:'回答简洁'});assert.equal(saved.settings.persona,'回答简洁');assert.equal(Object.hasOwn(JSON.parse(await readFile(join(f.home,'settings.json'),'utf8')),'progressMode'),false);
    assert.equal((await f.sent()).length,2);
  }
});

test('a long task and public commentary never push stage text, while typing, next task and restart still work', {timeout:40000}, async t=>{
  const f=await fixture(t,{holdTurn:true,progressEvents:true});await f.push('hold-first',{id:'original'});
  await f.until(async s=>s.current&&(await f.calls()).some(call=>call.method==='turn/start'));
  await delay(20500);
  assert.deepEqual((await f.sent()).map(text),['已接收，Codex 正在处理。']);
  assert.ok((await f.activity()).filter(e=>e.method==='sendtyping'&&e.body.status===1).length>=2);
  await f.push('next');await f.finishTurn('original');const done=await f.until(s=>s.tasks.length===2&&finished(s));
  assert.ok(done.tasks.every(task=>task.status==='completed'));assert.ok(done.tasks.every(task=>task.result.includes('⏱ 耗时')));
  assert.equal(done.tasks[0].title,'next');assert.equal((await f.sent()).length,4);
  await f.restart();await f.until(s=>!s.busy);assert.equal((await f.calls()).filter(call=>call.method==='turn/start').length,2);
  assert.equal((await f.sent()).length,4);
});

test('manual approval pauses typing and resumes it until completion without sending stage messages', {timeout:15000}, async t=>{
  const f=await fixture(t,{holdApprovalFinish:true});await f.push('approval-task',{id:'approval-original'});
  await f.until(async s=>s.current?.approval&&(await f.activity()).some(e=>e.method==='sendtyping'&&e.body.status===2));
  await f.until(async()=> (await f.sent()).map(text).some(s=>s.includes('/approve')));
  const count=(await f.activity()).length;
  const prompt=(await f.sent()).map(text).find(s=>s.includes('/approve'));
  await f.command('/approve '+prompt.match(/\/approve (\d{6})/)[1],/已批准/);
  await f.until(async()=> (await f.activity()).slice(count).some(e=>e.method==='sendtyping'&&e.body.status===1));
  await f.finishTurn('approval-original');await f.until(finished);
  const resumed=(await f.activity()).slice(count).filter(e=>e.method==='sendtyping');assert.ok(resumed.some(e=>e.body.status===1));assert.equal(resumed.at(-1).body.status,2);
  assert.ok(!(await f.sent()).map(text).some(s=>s.startsWith('处理中 ·')));
});
