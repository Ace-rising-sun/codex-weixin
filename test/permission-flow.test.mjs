import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './bridge-fixture.mjs';
import { testControl } from './support.mjs';
const finished = s => !s.busy && s.tasks[0]?.delivery === 'sent';
const text = message => message.item_list[0]?.text_item?.text || '';

test('saved reviewer is verified on the current, resumed and restarted conversations', { timeout: 15000 }, async t => {
  const f = await fixture(t, { retainResume:true }); await f.push('first'); const before = await f.until(finished);
  assert.equal(before.permissions.actual.approvalsReviewer, 'user');
  const saved = await testControl(f.home, 'save', { approvalsReviewer: 'auto_review' });
  assert.equal(saved.activeThread, before.activeThread); assert.equal(saved.permissions.status, 'applied');
  assert.equal(saved.permissions.actual.approvalsReviewer, 'auto_review');
  assert.ok((await f.calls()).some(call=>call.method==='thread/settings/update'));
  await f.restart(); await f.until(s => s.permissions.status === 'applied');
  await f.push('second'); const after = await f.until(s => s.tasks.length === 2 && finished(s));
  assert.equal(after.activeThread, before.activeThread);
  const turns = (await f.calls()).filter(call => call.method === 'turn/start');
  assert.deepEqual(turns.map(call => call.params.approvalsReviewer), ['user', 'auto_review']);
  assert.equal(turns[1].params.sandboxPolicy.networkAccess, false);
});

test('saving permissions during execution freezes this turn and applies to the next without interruption', { timeout: 15000 }, async t => {
  const f = await fixture(t, { holdTurn: true }); await f.push('hold-current',{id:'held-original'});
  const active = await f.until(async s => s.current?.title === 'hold-current' && s.permissions.actual && (await f.calls()).some(call=>call.method==='turn/start'));
  const saved = await testControl(f.home, 'save', { sandbox: 'workspace-write', approvalsReviewer: 'auto_review' });
  assert.equal(saved.permissions.status, 'pending',JSON.stringify({current:saved.current,busy:saved.busy,lastError:saved.lastError,tasks:saved.tasks.map(job=>({status:job.status,stage:job.stage}))})); assert.equal(saved.permissions.actual.sandbox, 'read-only');
  assert.equal(saved.permissions.actual.approvalsReviewer, 'user'); assert.equal(saved.activeThread, active.activeThread);
  const invalid = await testControl(f.home, 'save', { model: 'different-model' }); assert.match(invalid.error, /其他设置/);
  await f.push('next'); await f.finishTurn('held-original');
  const done = await f.until(s => s.tasks.length === 2 && finished(s));
  assert.equal(done.permissions.status, 'applied'); assert.equal(done.permissions.actual.approvalsReviewer, 'auto_review');
  const calls = await f.calls(), turns = calls.filter(call => call.method === 'turn/start');
  assert.deepEqual(turns.map(call => call.params.approvalsReviewer), ['user', 'auto_review']);
  assert.deepEqual(turns.map(call => call.params.sandboxPolicy.type), ['readOnly', 'workspaceWrite']);
  assert.equal(calls.filter(call => call.method === 'turn/interrupt').length, 0);
});

test('a server that retains the old reviewer does not execute with silently incorrect permissions', { timeout: 10000 }, async t => {
  const f = await fixture(t, { wrongReviewer: true, settings: { approvalsReviewer: 'auto_review' } });
  await f.push('must verify before execution');
  const result = await f.until(s => !s.busy && s.tasks[0]?.status === 'failed');
  assert.match(result.tasks[0].result, /未确认所选权限/); assert.equal(result.permissions.status, 'error');
  assert.equal((await f.calls()).filter(call => call.method === 'turn/start').length, 0);
});

test('parallel prompts are shown in order; rejection remains visible in task records and restart never reexecutes', { timeout: 15000 }, async t => {
  const f = await fixture(t); await f.push('double-approval-task');
  await f.until(async () => (await f.sent()).map(text).some(value => value.includes('/approve')));
  let prompts = (await f.sent()).map(text).filter(value => value.includes('/approve'));
  assert.equal(prompts.length, 1); assert.doesNotMatch(prompts[0], /fixture command|fixture-sensitive/);
  const first = prompts[0].match(/\/approve (\d{6})/)[1]; await f.command('/approve ' + first, /已批准/);
  await f.until(async () => (await f.sent()).map(text).filter(value => value.includes('/approve')).length === 2);
  prompts = (await f.sent()).map(text).filter(value => value.includes('/approve'));
  await f.command('/approve ' + first, /无效或已过期/);
  await f.command('/reject ' + prompts[1].match(/\/approve (\d{6})/)[1], /已拒绝/);
  const done = await f.until(finished);
  const detail = await testControl(f.home, 'task', { id: done.tasks[0].taskId });
  assert.deepEqual(detail.approvals.map(item => item.status), ['approved', 'rejected']);
  assert.match(detail.state, /含受阻或未确认操作/); assert.match(detail.result, /本人已拒绝/);
  assert.equal((await testControl(f.home, 'tasks', { filter: 'attention' })).matched, 1);
  const replies = (await f.calls()).filter(call => [900,901].includes(call.id) && !call.method);
  assert.deepEqual(replies.map(call => call.result.decision), ['accept', 'decline']);
  await f.restart(); await f.command('/status', /微信已连接/);
  assert.equal((await f.calls()).filter(call => call.method === 'turn/start').length, 1);
});

test('unknown approval delivery is not retried and automatic denial has a separate persisted reason', { timeout: 15000 }, async t => {
  const f = await fixture(t, { failApprovalPrompt: true }); await f.push('approval-task');
  const done = await f.until(finished);
  let detail = await testControl(f.home, 'task', { id: done.tasks[0].taskId });
  assert.equal(detail.approvals[0].status, 'delivery_unknown');
  assert.equal((await f.sent()).map(text).filter(value => value.includes('/approve')).length, 1);
  await f.push('auto-review-task'); const auto = await f.until(s => s.tasks.length === 2 && finished(s));
  detail = await testControl(f.home, 'task', { id: auto.tasks[0].taskId });
  assert.equal(detail.approvals[0].status, 'auto_denied'); assert.match(detail.result, /自动审查未通过/);
});

test('stopping a turn with parallel approvals never interrupts the replacement task', { timeout: 10000 }, async t => {
  const f = await fixture(t); await f.push('double-approval-task');
  const waiting = await f.until(s=>s.current?.approval);
  await f.push('next after stop'); await f.command('/stop', /已请求停止当前任务/);
  const done = await f.until(s=>s.tasks.length===2&&finished(s));
  const stopped = (await f.disk()).inbox.find(job=>job.taskId===waiting.tasks[0].taskId);
  assert.equal(stopped.status,'interrupted');
  assert.ok(stopped.approvals.every(item=>item.status==='stopped'));
  assert.equal(done.tasks[0].title,'next after stop'); assert.equal(done.tasks[0].status,'completed');
  assert.ok((await f.calls()).filter(call=>call.method==='turn/interrupt').every(call=>call.params.threadId===waiting.activeThread));
});

test('quota and natural language quota checks use the fixed read-only RPC without model turns', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  await f.command('看一下我的 codex 额度', /7 天额度剩余 75%/);
  await f.command('/quota', /查询时间/);
  const calls = await f.calls();
  assert.equal(calls.filter(call => call.method === 'account/rateLimits/read').length, 2);
  assert.equal(calls.filter(call => call.method === 'thread/start' || call.method === 'turn/start').length, 0);
  assert.equal((await f.status()).tasks.length, 0);
  const failed = await fixture(t, { failQuota: true }); await failed.command('/quota', /本次额度查询失败，未获取实时数据/);
  assert.equal((await failed.calls()).filter(call => call.method === 'turn/start').length, 0);
});

test('direct voice quota requests use the local query and never steer or create a model turn', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  const voice = id => ({message_type:1,message_id:id,from_user_id:'owner',context_token:'fixture-context',item_list:[{type:3,voice_item:{text:'看一下我的 Codex 额度'}}]});
  await f.push('', { raw:voice('voice-query') }); const first = await f.until(finished);
  assert.match(first.tasks[0].result, /7 天额度剩余 75%/);
  assert.equal((await f.calls()).filter(call=>call.method==='turn/start').length, 0);
  const active = await fixture(t, {holdTurn:true,settings:{messageMode:'steer'}});
  await active.push('hold-original',{id:'original'}); await active.until(s=>s.tasks[0]?.stage==='executing');
  await active.push('',{raw:voice('voice-follow')});
  await active.until(s=>s.tasks[0]?.supplementStatus==='local');
  assert.equal((await active.calls()).filter(call=>call.method==='turn/steer').length,0);
  await active.finishTurn('original'); await active.until(s=>!s.busy);
});
