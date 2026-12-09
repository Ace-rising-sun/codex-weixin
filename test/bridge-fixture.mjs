import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, readFile, appendFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { testControl } from './support.mjs';

const daemon = fileURLToPath(new URL('../runtime/daemon.mjs', import.meta.url));
export async function fixture(t, options = {}) {
  const home = await mkdtemp(join(tmpdir(), 'wx-messaging-'));
  const messages = [];
  const incomingFile = join(home, 'messages.json');
  const sentFile = join(home, 'sent.jsonl');
  const callsFile = join(home, 'calls.jsonl');
  const activityFile = join(home, 'activity.jsonl');
  const releaseFile = join(home, 'release');
  await mkdir(join(home,'media'), {recursive:true});
  const artifact = join(home, 'media', 'artifact.txt'); await writeFile(artifact, 'prepared attachment');
  await Promise.all([writeFile(incomingFile, ''), writeFile(sentFile, ''), writeFile(callsFile, ''), writeFile(activityFile, '')]);
  await writeFile(join(home, 'account.json'), JSON.stringify({ token: 'fixture', owner: 'owner', bot: 'bot' }));
  await writeFile(join(home, 'settings.json'), JSON.stringify({ workspace: home, ...(options.settings || {}) }));
  if (options.state) await writeFile(join(home, 'state.json'), JSON.stringify(typeof options.state === 'function' ? await options.state(home) : options.state));
  const fake = join(home, 'codex.cjs');
  await writeFile(fake, `
const { createInterface } = require('node:readline');
const {randomUUID}=require('node:crypto');
const { appendFileSync, existsSync } = require('node:fs');
if(process.argv.includes('exec')){
 const parent=process.ppid;const watch=setInterval(()=>{if(process.ppid!==parent)process.exit(0);try{process.kill(parent,0);}catch(error){if(error.code==='ESRCH')process.exit(0);}},50);watch.unref();
 let input='';process.stdin.on('data',bytes=>input+=bytes);process.stdin.on('end',()=>{
  const payload=JSON.parse(input);appendFileSync(process.env.TEST_CALLS,JSON.stringify({method:'memory/extract',params:payload})+'\\n');
  const finish=()=>{const candidates=JSON.parse(process.env.TEST_AUTO_CANDIDATES||'[]');console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({candidates})}}));process.exit(0);};
  if(process.env.TEST_AUTO_HOLD){const timer=setInterval(()=>{if(existsSync(process.env.TEST_RELEASE)){clearInterval(timer);finish();}},20);}else setTimeout(finish,Number(process.env.TEST_AUTO_DELAY||0));
 });
 return;
}
const send = message => console.log(JSON.stringify(message));
const event = (method, params) => send({ method, params });
let counter = 0, timer, finishApproval, active, approvalDeclined = false;
const outstandingApprovals = new Set();
const threadSettings = new Map();
process.stdin.on('end', () => process.exit(0));
createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  appendFileSync(process.env.TEST_CALLS, JSON.stringify(message) + '\\n');
  if ([900,901].includes(message.id) && !message.method) {
    if (message.result?.decision !== 'accept') approvalDeclined = true;
    outstandingApprovals.delete(message.id); if (!outstandingApprovals.size && finishApproval) finishApproval(); return;
  }
  if(message.id===950 && !message.method){if(active)active.finish();return;}
  let result = {};
  if(message.method==='model/list') {
    if(process.env.TEST_FAIL_MODELS){send({id:message.id,error:{code:-32000,message:'unavailable'}});return;}
    result={data:[{model:'gpt-6.2-sol',displayName:'Sol',supportedReasoningEfforts:[{reasoningEffort:'low'},{reasoningEffort:'high'}],defaultReasoningEffort:'high'},
      {model:'fixture-fast',displayName:'Fast',supportedReasoningEfforts:[{reasoningEffort:'minimal'},{reasoningEffort:'max'}],defaultReasoningEffort:'minimal'}]};
  }
  if(message.method==='config/read')result={config:{model_provider:'openai'}};
  if (['thread/start','thread/resume'].includes(message.method)) {
    const p = message.params;
    const id=p.threadId || randomUUID();
    const previous=threadSettings.get(id);
    result = previous && (process.env.TEST_RETAIN_RESUME || !p.sandbox) ? previous : { thread: {id}, cwd:p.cwd,
      approvalsReviewer:p.approvalsReviewer,approvalPolicy:p.approvalPolicy,
      sandbox:{type:({'read-only':'readOnly','workspace-write':'workspaceWrite','danger-full-access':'dangerFullAccess'})[p.sandbox],networkAccess:false} };
    threadSettings.set(id,result);
    if(process.env.TEST_WRONG_REVIEWER)result={...result,approvalsReviewer:'user'};
  }
  if(message.method==='thread/settings/update') {
    const p=message.params;threadSettings.set(p.threadId,{thread:{id:p.threadId},cwd:p.cwd,approvalsReviewer:p.approvalsReviewer,approvalPolicy:p.approvalPolicy,sandbox:p.sandboxPolicy});
    event('thread/settings/updated',{threadId:p.threadId,threadSettings:{cwd:p.cwd,approvalsReviewer:process.env.TEST_WRONG_REVIEWER?'user':p.approvalsReviewer,approvalPolicy:p.approvalPolicy,sandboxPolicy:p.sandboxPolicy}});
  }
  if (message.method === 'account/rateLimits/read') {
    if (process.env.TEST_FAIL_QUOTA) { send({id:message.id,error:{code:-32000,message:'quota unavailable'}}); return; }
    result={rateLimits:{primary:{usedPercent:20,windowDurationMins:300},secondary:{usedPercent:25,windowDurationMins:10080,resetsAt:1900000000},credits:{balance:'12.50'}}};
  }
  if (message.method === 'thread/resume' && message.params.threadId.startsWith('dead')) {
    send({ id: message.id, error: { code: -32600, message: 'active writer' } }); return;
  }
  if (message.method === 'thread/resume' && message.params.threadId.startsWith('exit-workspace-')) process.exit(0);
  if(message.method==='thread/compact/start'){
    if(process.env.TEST_COMPACT_REJECT){send({id:message.id,error:{code:-32601,message:'unknown method'}});return;}
    if(process.env.TEST_COMPACT_EXIT)process.exit(0);
    const threadId=message.params.threadId,turn='compact-'+(++counter);
    const finish=()=>{clearInterval(timer);active=null;
      if(!process.env.TEST_COMPACT_NO_ITEM&&!process.env.TEST_COMPACT_FAIL)event('item/completed',{threadId,turnId:turn,item:{id:'compaction-'+turn,type:'contextCompaction'}});
      event('turn/completed',{threadId,turn:{id:turn,status:process.env.TEST_COMPACT_FAIL?'failed':'completed'}});
    };
    const begin=()=>{
      if(!process.env.TEST_COMPACT_NO_START){event('turn/started',{threadId,turn:{id:turn,status:'inProgress'}});event('item/started',{threadId,turnId:turn,item:{id:'compaction-'+turn,type:'contextCompaction'}});}
      if(process.env.TEST_COMPACT_NOISE){event('item/completed',{threadId:'unrelated',turnId:turn,item:{type:'contextCompaction'}});event('item/completed',{threadId,turnId:'foreign-turn',item:{type:'contextCompaction'}});}
      active={turn,threadId,finish};
      if(process.env.TEST_COMPACT_HOLD)timer=setInterval(()=>{if(existsSync(process.env.TEST_RELEASE))finish();},20);else finish();
    };
    if(process.env.TEST_COMPACT_EARLY){begin();setTimeout(()=>send({id:message.id,result:{}}),50);}else{send({id:message.id,result:{}});begin();}
    return;
  }
  if (message.method === 'turn/start' && message.params.input[0].text === 'fail-task') { send({ id: message.id, error: { code: -32000, message: 'fixture failure' } }); return; }
  if (message.method === 'turn/start') {
    const turn = 'turn-' + message.params.clientUserMessageId;
    const threadId = message.params.threadId;
    result = { turn: { id: turn } };
    event('turn/started', { threadId, turn: { id: turn } });
    if(process.env.TEST_PROGRESS_EVENTS)event('item/completed',{threadId,turnId:turn,item:{type:'agentMessage',phase:'commentary',text:'已定位到问题，正在核对验证结果。'}});
    approvalDeclined = false;
    const finish = () => {
      clearInterval(timer); active = null;
      event('item/completed', { threadId, turnId: turn, item: { id: turn + '-comment', type: 'agentMessage', phase: 'commentary', text: 'hidden progress' } });
      event('item/completed', { threadId, turnId: turn, item: { id: turn + '-a', type: 'agentMessage', text: approvalDeclined ? '所请求的操作未获批准，未执行该操作。' : process.env.TEST_MODEL_MEMORY_TEXT || 'first answer' + (process.env.TEST_DISTINCT_ANSWERS ? ' ' + message.params.input[0].text : '') } });
      event('item/completed', { threadId, turnId: turn, item: { id: turn + '-b', type: 'agentMessage', text: 'second answer' + (process.env.TEST_ATTACHMENT && message.params.input[0].text === 'attachment-task' ? '\\nWEIXIN_MEDIA: ' + JSON.stringify({ path: process.env.TEST_ARTIFACT, kind: 'file' }) : '') } });
      event('turn/completed', { threadId, turn: { id: turn, status: 'completed' } });
    };
    active = { turn, threadId, finish };
    if (['approval-task','double-approval-task'].includes(message.params.input[0].text)) {
      finishApproval = process.env.TEST_HOLD_APPROVAL_FINISH ? () => { timer=setInterval(()=>{if(existsSync(process.env.TEST_FINISH+message.params.clientUserMessageId))finish();},20); } : finish; outstandingApprovals.clear();
      for (const id of message.params.input[0].text === 'double-approval-task' ? [900,901] : [900]) {
        outstandingApprovals.add(id);
        send({ id, method:'item/commandExecution/requestApproval',params:{threadId,turnId:turn,reason:'读取项目依赖信息 '+id,cwd:process.cwd(),command:'fixture command with token=fixture-sensitive-value'} });
      }
    }
    else if(message.params.input[0].text === 'question-task') {
      send({id:950,method:'item/tool/requestUserInput',params:{threadId,turnId:turn,itemId:'q',isBlocking:true,questions:[
        {id:'strategy',header:'方案',question:'请选择实现方案',options:[{label:'最小调整',description:'保留结构'},{label:'完整调整',description:'整理实现'}],isOther:false},
        {id:'detail',header:'补充',question:'还有什么要求',isOther:true,options:null}
      ]}});
    }
    else if(message.params.input[0].text === 'auto-review-task') {
      event('item/autoApprovalReview/started',{threadId,turnId:turn,reviewId:'review-'+turn,review:{status:'inProgress'}});
      event('item/autoApprovalReview/completed',{threadId,turnId:turn,reviewId:'review-'+turn,review:{status:'denied',rationale:'超出本次任务授权'}});
      timer=setTimeout(finish,Number(process.env.TEST_TURN_DELAY));
    }
    else if (process.env.TEST_HOLD_TURN && message.params.input[0].text.startsWith('hold-')) timer = setInterval(() => { if (existsSync(process.env.TEST_FINISH + message.params.clientUserMessageId)) finish(); }, 20);
    else timer = setTimeout(finish, Number(process.env.TEST_TURN_DELAY));
  }
  if (message.method === 'turn/steer') {
    const text = message.params.input.map(item => item.text || '').join(' ');
    if (text.includes('unknown-steer')) process.exit(0);
    if (text.includes('hold-steer')) return;
    if (text.includes('turn-ended')) { if (active) active.finish(); send({ id: message.id, error: { code: -32600, message: 'no active turn to steer' } }); return; }
    if (text.includes('reject-steer')) { send({ id: message.id, error: { code: -32600, message: 'different rejection' } }); return; }
    if (!active || active.turn !== message.params.expectedTurnId) { send({ id: message.id, error: { code: -32600, message: 'turn mismatch' } }); return; }
    result = { turnId: active.turn };
  }
  if (message.method === 'turn/interrupt') {
    clearInterval(timer); active = null;
    event('turn/completed', { threadId: message.params.threadId, turn: { id: message.params.turnId, status: 'interrupted' } });
  }
  send({ id: message.id, result });
});`);
  const preload = join(home, 'network.mjs');
  const memoryModule = new URL('../runtime/memory.mjs',import.meta.url).href;
  await writeFile(preload, `
import { readFile, appendFile, access } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
if (process.env.TEST_HOLD_MEMORY) {
  const {MemoryStore}=await import(${JSON.stringify(memoryModule)});
  const serialize=MemoryStore.prototype.serialize;
  MemoryStore.prototype.serialize=function(action){return serialize.call(this,async()=>{
    await appendFile(process.env.TEST_RELEASE+'.memory','1');
    while(true){try{await access(process.env.TEST_RELEASE);break;}catch{await delay(20);}}
    return action();
  });};
}
if(process.env.TEST_EXPRESSION_RANDOM) Math.random=()=>0;
if(process.env.TEST_FAIL_WORKSPACE_STATE){
 const fs=await import('node:fs');const {basename}=await import('node:path');const {syncBuiltinESMExports}=await import('node:module');const original=fs.promises.rename;let failed=false;
 fs.promises.rename=async(source,target)=>{
  if(!failed&&basename(target)==='state.json'){
   const data=JSON.parse(await readFile(source,'utf8'));
   if(basename(data.activeWorkspace||'')==='second-project'){failed=true;throw Object.assign(new Error('fixture state failure'),{code:'EIO'});}
  }
  return original(source,target);
 };syncBuiltinESMExports();
}
let polls = 0, receipts = 0;
globalThis.fetch = async (url, request) => {
  if (url.includes('/c2c/backup')) {
    await appendFile(process.env.TEST_RELEASE + '.download', '1');
    if (process.env.TEST_HOLD_DOWNLOAD) while (true) { try { await access(process.env.TEST_RELEASE); break; } catch { await delay(20, undefined, { signal: request.signal }); } }
    return new Response(await readFile(process.env.TEST_RELEASE + '.backup'));
  }
  if (url.includes('/c2c/upload')) {
    await appendFile(process.env.TEST_RELEASE + '.upload', '1');
    if (process.env.TEST_HOLD_UPLOAD) while (true) { try { await access(process.env.TEST_RELEASE); break; } catch { await delay(20, undefined, { signal: request.signal }); } }
    return new Response('', { headers: { 'x-encrypted-param': 'download' } });
  }
  const body = JSON.parse(request.body);
  if (url.includes('getconfig')) { await appendFile(process.env.TEST_ACTIVITY,JSON.stringify({method:'getconfig',body})+'\\n'); return Response.json({ret:0,typing_ticket:'fixture-ticket'}); }
  if (url.includes('sendtyping')) { await appendFile(process.env.TEST_ACTIVITY,JSON.stringify({method:'sendtyping',body})+'\\n'); return Response.json({ret:0}); }
  if (url.includes('getuploadurl')) return Response.json({ ret: 0, upload_full_url: 'https://novac2c.cdn.weixin.qq.com/c2c/upload' });
  if (url.includes('getupdates')) {
    if (process.env.TEST_STALE_POLL && !polls++) {
      await appendFile(process.env.TEST_RELEASE + '.held', '1');
      while (true) { try { await access(process.env.TEST_RELEASE); break; } catch { await delay(20); } }
      await appendFile(process.env.TEST_RELEASE + '.returned', '1');
      return Response.json({ msgs: [{ message_type: 1, message_id: 'stale', from_user_id: 'owner', context_token: 'old-context', item_list: [{ type: 1, text_item: { text: 'must not run' } }] }], get_updates_buf: 'old-cursor' });
    }
    if (process.env.TEST_IDLE_TIMEOUT && !polls++) throw new DOMException('idle', 'TimeoutError');
    await delay(20, undefined, { signal: request.signal });
    const input = (await readFile(process.env.TEST_INCOMING, 'utf8')).split('\\n').slice(0, -1).filter(Boolean).map(JSON.parse);
    const response = { ret: 0, msgs: input.slice(Number(body.get_updates_buf || 0)), get_updates_buf: String(input.length) };
    return new Response(JSON.stringify(response).replace(/"message_id":"(\\d{17,})"/g, '"message_id":$1'));
  }
  if (url.includes('sendmessage')) {
    const text = body.msg.item_list[0]?.text_item?.text || '';
    await appendFile(process.env.TEST_SENT, JSON.stringify(body.msg) + '\\n');
    if(text.startsWith('请回答')&&process.env.TEST_FAIL_QUESTION_PROMPT)throw new Error('question delivery unknown');
    if(text.startsWith('任务等待批准')&&process.env.TEST_FAIL_APPROVAL_PROMPT)throw new Error('approval delivery unknown');
    if (text.startsWith('已接收') && !receipts++ && process.env.TEST_HOLD_RECEIPT) {
      while (true) {
        try { await access(process.env.TEST_RELEASE); break; }
        catch { await delay(20, undefined, { signal: request.signal }); }
      }
      throw new Error('receipt delivery unknown');
    }
    if ((text.startsWith('任务 T') || text.startsWith('first answer')) && text.includes('first answer') && process.env.TEST_HOLD_RESULT) {
      while (true) { try { await access(process.env.TEST_RELEASE); break; } catch { await delay(20, undefined, { signal: request.signal }); } }
    }
    if ((text.startsWith('任务 T') || text.startsWith('first answer')) && text.includes('first answer') && process.env.TEST_FAIL_RESULT) throw new Error('result delivery unknown');
    return Response.json({ ret: 0 });
  }
  throw new Error('unexpected fixture endpoint');
};`);
  let child, logs = '';
  function start() { child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, daemon], {
    env: { ...process.env, CODEX_WEIXIN_HOME: home, CODEX_WEIXIN_CODEX: fake, TEST_INCOMING: incomingFile, TEST_SENT: sentFile, TEST_CALLS: callsFile, TEST_RELEASE: releaseFile,
      TEST_FAIL_WORKSPACE_STATE:options.failWorkspaceState?'1':'',TEST_FAIL_QUESTION_PROMPT:options.failQuestionPrompt?'1':'',TEST_FAIL_MODELS:options.failModels?'1':'',TEST_COMPACT_NOISE:options.compactNoise?'1':'',TEST_COMPACT_REJECT:options.compactReject?'1':'',TEST_COMPACT_EXIT:options.compactExit?'1':'',TEST_COMPACT_HOLD:options.compactHold?'1':'',TEST_COMPACT_NO_START:options.compactNoStart?'1':'',TEST_COMPACT_NO_ITEM:options.compactNoItem?'1':'',TEST_COMPACT_FAIL:options.compactFail?'1':'',TEST_COMPACT_EARLY:options.compactEarly?'1':'',TEST_EXPRESSION_RANDOM:options.expressionRandom?'1':'',TEST_ACTIVITY:activityFile,TEST_HOLD_APPROVAL_FINISH:options.holdApprovalFinish?'1':'',TEST_PROGRESS_EVENTS:options.progressEvents?'1':'',TEST_RETAIN_RESUME:options.retainResume?'1':'',TEST_WRONG_REVIEWER:options.wrongReviewer?'1':'',TEST_FAIL_QUOTA:options.failQuota?'1':'',TEST_FAIL_APPROVAL_PROMPT:options.failApprovalPrompt?'1':'',TEST_AUTO_CANDIDATES: JSON.stringify(options.autoCandidates||[]), TEST_AUTO_HOLD: options.holdAuto ? '1' : '', TEST_AUTO_DELAY: String(options.autoDelay||0), TEST_HOLD_TURN: options.holdTurn ? '1' : '', TEST_FINISH: join(home, 'finish-'), TEST_HOLD_MEMORY: options.holdMemory ? '1' : '', TEST_MODEL_MEMORY_TEXT: options.modelMemoryText || '', TEST_DISTINCT_ANSWERS: options.distinctAnswers ? '1' : '', TEST_HOLD_DOWNLOAD: options.holdDownload ? '1' : '', TEST_ARTIFACT: artifact, TEST_ATTACHMENT: options.attachment ? '1' : '', TEST_HOLD_UPLOAD: options.holdUpload ? '1' : '', TEST_STALE_POLL: options.stalePoll ? '1' : '', TEST_HOLD_RECEIPT: options.holdReceipt ? '1' : '', TEST_FAIL_RESULT: options.failResult ? '1' : '', TEST_HOLD_RESULT: options.holdResult ? '1' : '', TEST_IDLE_TIMEOUT: options.idleTimeout ? '1' : '', TEST_TURN_DELAY: String(options.turnDelay || 150) },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr.on('data', bytes => { logs += bytes; }); }
  start();
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve)); child.kill(); await exited;
    }
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const lines = async file => (await readFile(file, 'utf8')).split('\n').slice(0, -1).filter(Boolean).map(JSON.parse);
  const status = () => testControl(home, 'status');
  async function until(predicate) {
    for (let attempt = 0; attempt < 300; attempt++) {
      const value = await status().catch(() => null);
      if (value && await predicate(value)) return value;
      await delay(25);
    }
    throw new Error('Fixture did not reach expected state: ' + logs);
  }
  await until(() => true);
  return { home, status, until, calls: () => lines(callsFile), activity: () => lines(activityFile), sent: () => lines(sentFile), disk: async () => JSON.parse(await readFile(join(home, 'state.json'), 'utf8')),
    release: () => writeFile(releaseFile, ''),
    finishTurn: id => writeFile(join(home, 'finish-' + id), ''),
    async restart(nextAccount) { const exited = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGKILL'); await exited; if(nextAccount) { messages.length=0; await writeFile(incomingFile,''); await writeFile(join(home,'account.json'),JSON.stringify(nextAccount)); } start(); await until(() => true); },
    async push(text, { id = 'message-' + messages.length, sender = 'owner', context = 'fixture-context', raw } = {}) {
      messages.push(raw === undefined ? { message_type: 1, message_id: id, from_user_id: sender, context_token: context, item_list: [{ type: 1, text_item: { text } }] } : raw);
      // Append complete records; replacing a file held by a reader races on Windows.
      await appendFile(incomingFile, JSON.stringify(messages.at(-1)) + '\n');
    },
    async command(text, expected) {
      const before = (await lines(sentFile)).length;
      await this.push(text);
      await until(async () => (await lines(sentFile)).slice(before).some(message => expected.test(message.item_list[0]?.text_item?.text || '')));
    },
  };
}
