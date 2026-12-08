import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {naturalControl,modelCatalog} from '../runtime/chat-controls.mjs';
import {fixture} from './bridge-fixture.mjs';
import {testControl} from './support.mjs';
const done=s=>!s.busy&&s.tasks[0]?.delivery==='sent';
const turns=async f=>(await f.calls()).filter(c=>c.method==='turn/start');

test('natural controls are standalone and reject quoted, negative and compound instructions',()=>{
 for(const [text,command] of [['换个模型','/model'],['切换模型 fixture-fast','/model fixture-fast'],['切到 demo 项目','/dir demo'],['找上次讨论记忆机制的会话','/search 记忆机制'],['把当前会话改名为 每日开发','/rename 每日开发'],['把推理强度调到 max','/effort max']])assert.equal(naturalControl(text),command,text);
 for(const text of ['不要换个模型','“换个模型”','解释怎么切换模型','```\n/dir x\n```','查看工作区并删除文件','他说切到 demo 项目'])assert.equal(naturalControl(text),null,text);
});

test('model list follows pagination, skips hidden and duplicate entries, and reports malformed responses',async()=>{
 let calls=0;const models=await modelCatalog({request:async()=>++calls===1?{data:[{model:'a',supportedReasoningEfforts:[{reasoningEffort:'max'}]}],nextCursor:'next'}:{data:[{model:'a'},{model:'b',hidden:true},{model:'c'}]}});
 assert.deepEqual(models.map(m=>m.model),['a','c']);assert.equal(calls,2);
 await assert.rejects(modelCatalog({request:async()=>({})}),/模型列表/);
 await assert.rejects(modelCatalog({request:async()=>({data:[],nextCursor:'same'})}),/分页未推进/);
});

test('Weixin can change independent model and supported effort without a new model turn or loss of its thread',{timeout:20000},async t=>{
 const f=await fixture(t);await f.push('first');const before=await f.until(done);
 await f.command('换个模型',/M2.*fixture-fast/);await f.command('M2',/已切换模型：fixture-fast/);
 const saved=await f.status();assert.equal(saved.settings.model,'fixture-fast');assert.equal(saved.settings.effort,'minimal');assert.equal(saved.activeThread,before.activeThread);assert.equal(saved.settings.sandbox,before.settings.sandbox);
 await f.command('/effort high',/不支持此强度/);await f.command('把推理强度调到 max',/已设置推理强度：max/);
 assert.equal((await turns(f)).length,1);
 await f.push('next');await f.until(s=>s.tasks.length===2&&done(s));const last=(await turns(f)).at(-1);assert.equal(last.params.model,'fixture-fast');assert.equal(last.params.effort,'max');assert.equal(last.params.threadId,before.activeThread);
 await f.command('M1',/选择已过期/);
});

test('model failures and busy execution never silently change settings',{timeout:15000},async t=>{
 const failed=await fixture(t,{failModels:true});await failed.command('/model',/暂时无法读取/);assert.equal((await failed.status()).settings.model,'gpt-6.2-sol');assert.equal((await turns(failed)).length,0);
 const f=await fixture(t,{holdTurn:true});await f.push('hold-active');await f.until(s=>s.current);await f.command('/model fixture-fast',/任务执行中/);assert.equal((await f.status()).settings.model,'gpt-6.2-sol');await f.finishTurn('message-0');
});

test('registered workspaces switch to fresh contexts and search, rename, preview restore the original conversation',{timeout:25000},async t=>{
 const f=await fixture(t,{distinctAnswers:true});const other=join(f.home,'second-project');await mkdir(other);
 await testControl(f.home,'save',{workspaces:[other]});await f.push('参数同步记忆机制');const original=await f.until(done);
 await f.command('把当前会话改名为 参数同步讨论',/已修改插件会话名称/);
 await f.command('/dir',/W2/);await f.command('W2',/已切换工作目录/);assert.equal((await f.status()).activeThread,null);
 await f.push('第二个项目');await f.until(s=>s.tasks.length===2&&done(s));assert.notEqual((await f.status()).activeThread,original.activeThread);
 await f.command('找上次讨论记忆机制的会话',/C1.*参数同步讨论/);await f.command('C1',/已切换到.*参数同步讨论/);
 const after=await f.status();assert.equal(after.activeThread,original.activeThread);assert.equal(after.currentWorkspace,f.home);
 await f.command('查看当前会话',/最近回复.*first answer/);assert.equal((await turns(f)).length,2);
 await f.command('/dir '+f.home,/已切换工作目录/);assert.equal((await f.status()).activeThread,null,'explicit directory selection must reset a resumed thread even when it matches the configured default');
 await f.command('/dir unknown-project',/未登记/);
});

test('workspace switching respects queued work and collected materials',{timeout:15000},async t=>{
 const f=await fixture(t);await f.command('/collect',/开始收集/);await f.command('材料',/已收集/);await f.command('/dir '+f.home,/提交或清空/);assert.equal((await f.status()).collection.messages,1);
});

test('questions reach the owner, choices and custom answers return in one native response, and typing pauses',{timeout:20000},async t=>{
 const f=await fixture(t,{settings:{messageMode:'steer'}});await f.push('question-task');
 const waiting=await f.until(s=>s.current?.question&&s.tasks[0]?.stage==='question');
 await f.until(async()=> (await f.sent()).some(m=>m.item_list[0].text_item?.text.includes('/answer')));
 const code=(await f.sent()).map(m=>m.item_list[0].text_item?.text||'').find(s=>s.includes('/answer')).match(/\/answer (\d{6})/)[1];
 await f.push('1',{sender:'stranger'});await f.until(s=>s.diagnostics.ignored>0);
 await f.command('1',/继续回答下一题/);await f.until(async()=> (await f.sent()).filter(m=>m.item_list[0].text_item?.text.startsWith('请回答')).length===2);const second=(await f.sent()).filter(m=>m.item_list[0].text_item?.text.startsWith('请回答')).at(-1).item_list[0].text_item.text.match(/\/answer (\d{6})/)[1];await f.command('/answer '+code+' 1',/过期/);await f.command('回答 '+second+' 保持兼容',/回答已提交/);
 await f.until(done);const responses=(await f.calls()).filter(c=>c.id===950&&!c.method);assert.equal(responses.length,1);
 assert.deepEqual(responses[0].result.answers,{strategy:{answers:['最小调整']},detail:{answers:['保持兼容']}});
 assert.equal((await turns(f)).length,1);assert.equal((await f.calls()).filter(c=>c.method==='turn/steer').length,0);
 const detail=await testControl(f.home,'task',{id:waiting.tasks[0].taskId});assert.equal(detail.questions[0].status,'answered');
 await f.command('/answer '+code+' 1',/无效或已过期/);
});

test('restart never replays a pending question or reruns its task',{timeout:15000},async t=>{
 const f=await fixture(t);await f.push('question-task');await f.until(async s=>s.current?.question&&(await f.sent()).some(m=>m.item_list[0].text_item?.text.startsWith('请回答')));await f.restart();await f.command('/status',/等待回答 否/);assert.equal((await turns(f)).length,1);assert.equal((await f.disk()).inbox[0].questions[0].status,'stopped');
});

test('unknown question delivery cancels with no selected answer and never retries',{timeout:15000},async t=>{
 const f=await fixture(t,{failQuestionPrompt:true});await f.push('question-task');await f.until(done);const replies=(await f.calls()).filter(c=>c.id===950&&!c.method);assert.deepEqual(replies.map(c=>c.result),[{answers:{}}]);assert.equal((await f.disk()).inbox[0].questions[0].status,'delivery_unknown');
});
