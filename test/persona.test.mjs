import test from 'node:test';
import assert from 'node:assert/strict';
import {tmpdir} from 'node:os';
import {defaults,validateSettings} from '../runtime/store.mjs';
import {receiptText,personaContext} from '../runtime/persona.mjs';
import {fixture} from './bridge-fixture.mjs';
import {testControl} from './support.mjs';

test('defaults preserve the original receipt and legacy persona without a mandatory migration',async()=>{
 assert.equal(receiptText(defaults),'已接收，Codex 正在处理。');
 const old=await validateSettings({workspace:tmpdir(),persona:'原有角色设定'});assert.equal(old.persona,'原有角色设定');assert.equal(old.roleName,'');
 assert.equal(receiptText({...old,roleName:'小玉'}),'已接收，Codex 正在处理。');
 assert.equal(receiptText({...old,roleName:'小玉',receiptTemplate:'{角色名}收到，马上看看。'}),'小玉收到，马上看看。');
 assert.match(personaContext({...old,roleName:'小玉'}),/小玉.*\n原有角色设定/s);
});

test('role and receipt validation rejects empty, oversized and unsupported templates',async()=>{
 for(const changes of [{roleName:'a'.repeat(31)},{roleName:'name\nextra'},{receiptTemplate:''},{receiptTemplate:'a'.repeat(201)},{receiptTemplate:'收到，{用户名}' }])await assert.rejects(validateSettings({...defaults,workspace:tmpdir(),...changes}));
});

test('custom task receipts and role context are real while control replies stay truthful', {timeout:14000},async t=>{
 const f=await fixture(t,{settings:{roleName:'小玉',persona:'温和，先给结论',receiptTemplate:'{角色名}收到啦。'}});await f.push('帮我看看');await f.until(s=>!s.busy&&s.tasks[0]?.delivery==='sent');
 const texts=(await f.sent()).map(m=>m.item_list[0].text_item.text);assert.equal(texts[0],'小玉收到啦。');
 const turn=(await f.calls()).find(c=>c.method==='turn/start');assert.match(turn.params.additionalContext['weixin-channel'].value,/小玉/);assert.match(turn.params.additionalContext['weixin-channel'].value,/温和，先给结论/);
 await f.command('/status',/微信已连接/);assert.equal((await f.sent()).filter(m=>m.item_list[0].text_item.text==='小玉收到啦。').length,1);
 await f.until(s=>!s.busy);
 const saved=await testControl(f.home,'save',{roleName:'助手乙'});assert.equal(saved.error,undefined);assert.equal(saved.settings.persona,'温和，先给结论');
});

test('queue and supplemental receipts do not falsely use the configured processing phrase',{timeout:14000},async t=>{
 const f=await fixture(t,{holdTurn:true,settings:{roleName:'小玉',receiptTemplate:'{角色名}在处理。'}});await f.push('hold-first',{id:'first'});await f.until(s=>s.current);
 await f.push('second');await f.until(async s=>s.tasks.length===2&&(await f.sent()).some(m=>m.item_list[0].text_item.text.includes('排队')));
 assert.ok((await f.sent()).some(m=>m.item_list[0].text_item.text==='已接收，正在本会话中排队。'));await f.finishTurn('first');await f.until(s=>!s.busy);
});
