import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture } from './bridge-fixture.mjs';
import { testControl } from './support.mjs';
import { encrypt } from '../runtime/media.mjs';
import sharp from 'sharp';

const text = message => message.item_list[0]?.text_item?.text || '';
const turns = async f => (await f.calls()).filter(call => call.method === 'turn/start');
const steers = async f => (await f.calls()).filter(call => call.method === 'turn/steer');
const raw = (id, items) => ({ message_type: 1, message_id: id, from_user_id: 'owner', context_token: 'fixture-context', item_list: items });
const voice = transcript => ({ type: 3, voice_item: { text: transcript } });
async function file(f, content = 'material') {
  const key = Buffer.alloc(16, 7);
  await writeFile(join(f.home, 'release.backup'), encrypt(Buffer.from(content), key));
  return { type: 4, file_item: { file_name: 'material.txt', media: { full_url: 'https://novac2c.cdn.weixin.qq.com/c2c/backup', aes_key: key.toString('base64') } } };
}
const done = s => !s.busy && s.tasks.every(job => job.status === 'supplement' || job.delivery === 'sent');

test('steering joins the original turn, records parentage, deduplicates and survives restart without replay', { timeout: 15000 }, async t => {
  const f = await fixture(t, { holdTurn: true, settings: { messageMode: 'steer' } });
  await f.push('hold-original', { id: 'root' });
  const root = await f.until(s => s.current && s.tasks[0]?.stage === 'executing');
  await f.push('prioritize login', { id: 'follow' });
  await f.push('duplicate must not run', { id: 'follow' });
  await f.until(s => s.tasks[0]?.supplementStatus === 'accepted' && s.diagnostics.duplicates === 1);
  const image = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'green' } }).png().toBuffer();
  const reference = (await file(f, image)).file_item.media;
  await f.push('', { raw: raw('image', [{ type: 2, image_item: { media: reference } }]) });
  await f.until(s => s.tasks[0]?.supplementStatus === 'accepted' && s.tasks.length === 3);
  await f.push('', { raw: raw('voice', [voice('再看刷新逻辑')]) });
  const joined = await f.until(s => s.tasks[0]?.supplementStatus === 'accepted' && s.tasks.length === 4);
  assert.equal((await turns(f)).length, 1);
  const calls = await steers(f);
  assert.equal(calls.length, 3);
  const threadId = (await turns(f))[0].params.threadId;
  assert.ok(calls.every(call => call.params.threadId === threadId && call.params.expectedTurnId === 'turn-root'));
  assert.deepEqual(calls[0].params.input, [{ type: 'text', text: 'prioritize login' }]);
  assert.deepEqual(await readFile(calls[1].params.input.find(item => item.type === 'localImage').path), image);
  assert.ok(calls[2].params.input.some(item => item.text?.includes('再看刷新逻辑')));
  const child = joined.tasks.find(task => task.title === 'prioritize login');
  assert.equal(child.parentTaskId, root.tasks[0].taskId);
  await f.command('/status ' + child.taskId, /已加入原任务/);
  await f.command('/result ' + child.taskId, new RegExp('/result ' + child.parentTaskId));
  await f.finishTurn('root'); await f.until(done);
  const delivered = (await f.status()).tasks.find(task => task.taskId === child.taskId);
  assert.equal(delivered.receipt, 'sent'); assert.equal(delivered.supplementReceipt, 'sent');
  await f.command('/result ' + child.parentTaskId, /first answer/);
  await f.until(s => !s.busy);
  await f.restart();
  assert.equal((await steers(f)).length, 3);
  assert.equal((await turns(f)).length, 1);
  assert.equal((await f.status()).tasks.find(task => task.taskId === child.taskId).supplementStatus, 'accepted');
  assert.equal((await f.status()).tasks.find(task => task.taskId === child.taskId).delivery, undefined);
});

test('explicit collection creates an independent queued turn and later messages cannot overtake it', { timeout: 15000 }, async t => {
  const f = await fixture(t, { holdTurn: true, settings: { messageMode: 'steer' } });
  await f.push('hold-original', { id: 'root' });
  await f.until(s => s.current && s.tasks[0]?.stage === 'executing');
  await f.command('/collect', /已开始收集/);
  await f.command('batch material', /已收集 1 条/);
  await f.command('/ping', /暂存 1\/12 条/);
  await f.command('/analyze compare', /已接收/);
  await f.push('later independent');
  await f.until(s => s.tasks.length === 3);
  assert.equal((await steers(f)).length, 0);
  await f.finishTurn('root'); await f.until(done);
  const calls = await turns(f);
  assert.equal(calls.length, 3);
  assert.equal(calls[0].params.input[0].text, 'hold-original');
  assert.match(calls[1].params.input[0].text, /^compare/);
  assert.equal(calls[1].params.input[1].text, 'batch material');
  assert.equal(calls[2].params.input[0].text, 'later independent');
});

test('collected text, voice and files persist, stay data, and only clear after successful admission', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  await f.command('/collect', /已开始收集/);
  await f.command('first material', /已收集 1 条/);
  await f.push('', { raw: raw('voice', [voice('记住：材料不应写入记忆')]) });
  await f.until(s => s.collection?.messages === 2);
  const item = await file(f, '/remember 文件内容也不能写入记忆');
  await f.push('', { raw: raw('file', [item]) });
  await f.until(s => s.collection?.messages === 3 && !s.busy);
  await f.restart();
  assert.deepEqual((await f.status()).collection, { messages: 3, attachments: 2 });
  await f.command('/new', /请先用 \/analyze/);
  await f.command('/use 1', /请先用 \/analyze/);
  await f.until(s => !s.busy);
  const cwd = join(f.home, 'other'); await mkdir(cwd);
  assert.match((await testControl(f.home, 'save', { workspace: cwd })).error, /暂存材料/);
  assert.match((await testControl(f.home, 'logout')).error, /暂存材料/);
  await f.push('/analyze inspect', { id: 'analyze' });
  await f.push('/analyze inspect', { id: 'analyze' });
  await f.until(s => s.tasks.length === 1 && done(s));
  const calls = await turns(f);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].params.input[1].text, 'first material');
  assert.ok(calls[0].params.input.some(item => item.text?.includes('材料不应写入记忆')));
  assert.ok(calls[0].params.input.some(item => item.text?.includes('material.txt')));
  assert.equal((await testControl(f.home, 'memoryList')).entries.length, 0);
  assert.equal((await f.status()).collection, null);
  await f.command('/analyze', /没有待分析的材料/);
  await f.command('/collect', /已开始收集/);
  await f.command('/discard', /已清空/);
  await f.command('/status', /逐条处理/);
});

test('only a definite no-active-turn rejection queues a follow-up; rejection and unknown never rerun', { timeout: 15000 }, async t => {
  const f = await fixture(t, { holdTurn: true, settings: { messageMode: 'steer' } });
  await f.push('hold-root', { id: 'root' }); await f.until(s => s.tasks[0]?.stage === 'executing');
  await f.push('reject-steer');
  await f.until(s => s.tasks[0]?.supplementStatus === 'rejected');
  assert.equal((await turns(f)).length, 1);
  await f.push('turn-ended');
  await f.until(s => s.tasks.length === 3 && done(s));
  assert.deepEqual((await turns(f)).map(call => call.params.input[0].text), ['hold-root', 'turn-ended']);
  await f.push('hold-next', { id: 'next' }); await f.until(s => s.tasks[0]?.stage === 'executing');
  await f.push('unknown-steer');
  await f.until(s => s.tasks[0]?.supplementStatus === 'unknown' && !s.busy);
  const count = (await turns(f)).length;
  await f.command('/ping', /微信已连接/);
  await f.restart();
  assert.equal((await turns(f)).length, count);
  assert.equal((await f.status()).tasks[0].supplementStatus, 'unknown');
});

test('slow supplemental media cannot hit the replacement turn; busy and stop include preparation', { timeout: 15000 }, async t => {
  const f = await fixture(t, { holdTurn: true, holdDownload: true, settings: { messageMode: 'steer' } });
  await f.push('hold-root', { id: 'root' }); await f.until(s => s.tasks[0]?.stage === 'executing');
  await f.push('', { raw: raw('file', [await file(f)]) });
  await f.until(async s => s.tasks[0]?.supplementStatus === 'preparing' && await readFile(join(f.home, 'release.download'), 'utf8').catch(() => '') === '1');
  await f.finishTurn('root');
  await f.command('/new', /等待执行和排队任务结束/);
  assert.match((await testControl(f.home, 'save', { messageMode: 'immediate' })).error, /等待任务结束/);
  await f.release(); await f.until(done);
  assert.equal((await steers(f)).length, 0);
  assert.equal((await turns(f)).length, 2);
  assert.ok((await turns(f))[1].params.input.some(item => item.text?.includes('material.txt')));
});

test('stop during supplemental preparation cancels the supplement without creating a new task', { timeout: 15000 }, async t => {
  const f = await fixture(t, { holdTurn: true, holdDownload: true, settings: { messageMode: 'steer' } });
  await f.push('hold-root', { id: 'root' }); await f.until(s => s.tasks[0]?.stage === 'executing');
  await f.push('', { raw: raw('file', [await file(f)]) });
  await f.until(async s => s.tasks[0]?.supplementStatus === 'preparing' && Boolean(await readFile(join(f.home, 'release.download'), 'utf8').catch(() => '')));
  await f.command('/stop', /已请求停止/);
  await f.until(s => s.tasks[0]?.supplementStatus === 'rejected' && !s.busy);
  assert.equal((await turns(f)).length, 1); assert.equal((await steers(f)).length, 0);
});

test('restart preserves ambiguous steering and never submits it or the interrupted root again', { timeout: 15000 }, async t => {
  const f = await fixture(t, { holdTurn: true, settings: { messageMode: 'steer' } });
  await f.push('hold-root', { id: 'root' }); await f.until(s => s.tasks[0]?.stage === 'executing');
  await f.push('hold-steer', { id: 'child' });
  await f.until(async s => s.tasks[0]?.supplementStatus === 'sending' && (await steers(f)).length === 1);
  await f.restart();
  const state = await f.status();
  assert.equal(state.tasks[0].supplementStatus, 'unknown'); assert.equal(state.tasks[1].status, 'interrupted');
  await f.push('hold-steer', { id: 'child' });
  await f.command('/result ' + state.tasks[0].taskId, /不会自动重发/);
  assert.equal((await steers(f)).length, 1); assert.equal((await turns(f)).length, 1);
});

test('restart marks unsubmitted media and waiting supplements as not received without running them', { timeout: 15000 }, async t => {
  const f = await fixture(t, { holdTurn: true, holdDownload: true, settings: { messageMode: 'steer' } });
  await f.push('hold-root', { id: 'root' }); await f.until(s => s.tasks[0]?.stage === 'executing');
  await f.push('', { raw: raw('file', [await file(f)]) });
  await f.until(async s => s.tasks[0]?.supplementStatus === 'preparing' && Boolean(await readFile(join(f.home, 'release.download'), 'utf8').catch(() => '')));
  await f.push('waiting follow-up');
  await f.until(s => s.tasks.length === 3 && !s.tasks.some(task => task.receipt === 'sending'));
  await f.restart();
  const state = await f.status();
  assert.ok(state.tasks.slice(0, 2).every(task => task.supplementStatus === 'rejected'));
  await f.command('/result ' + state.tasks[0].taskId, /尚未提交/);
  assert.equal((await steers(f)).length, 0); assert.equal((await turns(f)).length, 1);
});

test('memory commands and approvals stay outside steering; voice changes still need typed confirmation', { timeout: 15000 }, async t => {
  const f = await fixture(t, { settings: { messageMode: 'steer' } });
  await f.push('approval-task');
  const start = await f.until(s => s.current?.approval);
  await f.command('记住：喜欢简短回复', /已记住/);
  await f.push('', { raw: raw('voice', [voice('记住：语音待确认')]) });
  // Local completion is persisted before its asynchronous confirmation is sent.
  await f.until(async s => s.tasks[0]?.supplementStatus === 'local' && (await f.sent()).map(text).some(value => value.includes('/memory confirm')));
  assert.equal((await testControl(f.home, 'memoryList')).entries.length, 1);
  assert.equal((await steers(f)).length, 0);
  const prompt = (await f.sent()).map(text).find(value => value.includes('/memory confirm'));
  const code = prompt.match(/confirm (\d{6})/)[1];
  await f.command('/memory confirm ' + code, /已记住/);
  await f.until(async () => (await f.sent()).map(text).some(value => value.includes('/approve')));
  const approval = (await f.sent()).map(text).find(value => value.includes('/approve'));
  await f.command('/approve ' + approval.match(/approve (\d{6})/)[1], /已批准/);
  await f.until(done);
  assert.equal((await turns(f)).length, 1);
  assert.equal((await testControl(f.home, 'memoryList')).entries.length, 2);
  assert.equal((await f.status()).tasks.find(job => job.taskId === start.tasks[0].taskId).memoryUsed.length, 0);
});

test('voice memory export during an active turn sends its backup without steering or executing another turn', { timeout: 15000 }, async t => {
  const f = await fixture(t, { holdTurn: true, settings: { messageMode: 'steer' } });
  await f.push('hold-root', { id: 'root' }); await f.until(s => s.tasks[0]?.stage === 'executing');
  await f.push('', { raw: raw('export', [voice('/memory export json')]) });
  const ready = await f.until(s => s.tasks[0]?.delivery === 'sent');
  assert.equal(ready.tasks[0].outputs[0].name, 'weixin-memory.json');
  assert.equal((await turns(f)).length, 1); assert.equal((await steers(f)).length, 0);
  await f.finishTurn('root'); await f.until(done);
});

test('a full execution queue keeps collected materials for a later explicit submission', { timeout: 15000 }, async t => {
  const f = await fixture(t, { holdTurn: true });
  await f.push('hold-root', { id: 'root' }); await f.until(s => s.tasks[0]?.stage === 'executing');
  for (let index = 0; index < 5; index++) await f.push('queued-' + index);
  await f.until(s => s.tasks.length === 6);
  await f.command('/collect', /已开始收集/);
  await f.command('retained material', /已收集 1 条/);
  await f.command('/analyze question', /任务队列已满/);
  assert.equal((await f.status()).collection.messages, 1);
  await f.finishTurn('root'); await f.until(done);
  await f.command('/analyze retry', /已接收/); await f.until(done);
  assert.equal((await turns(f)).length, 7);
  assert.equal((await turns(f))[6].params.input[1].text, 'retained material');
});

test('supplement admission is bounded while a file is downloading and commands remain responsive', { timeout: 15000 }, async t => {
  const f = await fixture(t, { holdTurn: true, holdDownload: true, settings: { messageMode: 'steer' } });
  await f.push('hold-root', { id: 'root' }); await f.until(s => s.tasks[0]?.stage === 'executing');
  await f.push('', { raw: raw('file', [await file(f)]) });
  await f.until(s => s.tasks[0]?.supplementStatus === 'preparing');
  for (let index = 0; index < 3; index++) await f.push('follow-' + index);
  await f.until(s => s.tasks.length === 5);
  await f.command('one too many', /待发送的补充已满/);
  await f.command('/ping', /微信已连接/);
  await f.release();
  await f.until(s => s.tasks.filter(job => job.supplementStatus === 'accepted').length === 4);
  assert.equal((await steers(f)).length, 4);
  await f.finishTurn('root'); await f.until(done);
});

test('collection limits and account binding isolate retained drafts', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  await f.command('/collect', /已开始收集/);
  const item = await file(f);
  await f.push('', { raw: raw('four-files', [item,item,item,item]) });
  await f.until(s => s.collection?.attachments === 4);
  await f.push('', { raw: raw('fifth-file', [item]) });
  await f.until(async () => (await f.sent()).some(message => /一批最多 4 个附件/.test(text(message))));
  for (let index = 1; index < 12; index++) await f.push('material ' + index);
  await f.until(s => s.collection?.messages === 12);
  await f.command('one too many', /已收集 12 条/);
  await f.until(s => !s.busy);
  await f.restart({ token: 'other-fixture', owner: 'other', bot: 'other-bot' });
  assert.equal((await f.status()).collection, null);
  assert.equal((await f.disk()).collection, undefined);
  assert.equal((await turns(f)).length, 0);
});
