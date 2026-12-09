import { createServer } from 'node:http';
import { chmod, mkdir, rm, open, readFile, writeFile, stat } from 'node:fs/promises';
import { randomInt, timingSafeEqual } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import QRCode from 'qrcode';
import { listHistory } from './history.mjs';
import { workspaceIdentity, rememberedSession, selectWorkspaceSession, retainWorkspaceHistory } from './workspace-sessions.mjs';
import { prepareInput, prepareTaskInput, prepareOutput, newMediaDirectory, deliveryInstructions } from './media-flow.mjs';
import { disposeAudio } from './audio-video.mjs';
import { Codex } from './codex.mjs';
import { home, socket, read, save, defaults, validateSettings, isWindows, controlKey } from './store.mjs';
import { Weixin, incoming, trustedOrigin } from './weixin.mjs';
import { Outbox, queueResult } from './outbox.mjs';
import { accountKey, taskId, findTask, taskState, recoverTasks, attachmentState } from './tasks.mjs';
import { MemoryWorker } from './memory-worker.mjs';
import { permissionSelection, samePermissions, permissionPolicy, configureThreadPermissions, permissionSummary } from './permissions.mjs';
import { ApprovalQueue, approvalMethods, approvalLabels, approvalNeedsAttention, approvalResultNote, recordAutoReview } from './approvals.mjs';
import { TypingIndicator, resultWithDuration } from './progress.mjs';
import { receiptText, personaContext } from './persona.mjs';
import { StickerStore, stickerAllowed, stickerContext, takeSticker } from './stickers.mjs';
import { isQuotaCommand, formatQuota } from './quota.mjs';
import { isCompactCommand } from './compaction.mjs';
import { QuestionQueue, questionLabels, questionNeedsAttention } from './questions.mjs';
import { ChatControls, naturalControl, modelCatalog, conversationPreview } from './chat-controls.mjs';
import { MemoryStore, workspaceKey, selectMemory, memoryPrompt, parseMemoryCommand, exportMemory, memoryHelp } from './memory.mjs';

process.umask(0o077);
await mkdir(home, { recursive: true, mode: 0o700 });
const storedSettings = await read('settings', {});
let settings = { ...defaults, ...storedSettings };
delete settings.voiceDelivery;
delete settings.progressMode;
let account = await read('account', null);
let state = await read('state', { cursor: '', inbox: [], seen: [], history: [], thread: null });
const bindingKey = accountKey(account);
if (state.accountKey && state.accountKey !== bindingKey) state = { accountKey: bindingKey, cursor: '', inbox: [], outbox: [], memoryJobs: [], seen: [], history: state.history, thread: null };
state.accountKey = bindingKey;
if (state.collection?.accountKey !== bindingKey) delete state.collection;
recoverTasks(state, bindingKey);
for (const submission of state.outgoingMessages || []) {
  if (submission.status === 'sending') { submission.status = 'unknown'; submission.errorCode = 'Interrupted'; }
}
for (const entry of state.history) entry.accountKey ||= accountKey(account);
const stickers = new StickerStore(home + '/stickers');
const memory = new MemoryStore(settings.memoryDirectory, settings.memoryCapacity);
let writing = Promise.resolve();
function persist() { const snapshot = structuredClone(state); writing = writing.then(() => save('state', snapshot)); return writing; }
let client = createClient(account);
let session = null;
let polling = null;
let worker = false;
let current = null;
let app = null;
let loadedThread = null;
let appliedPermissions = null;
let permissionApplying = null;
let permissionError = '';
let connected = false;
let lastError = '';
let closing = false;
let mutation = Promise.resolve();
let mutating = false;
const receipts = new Map();
const supplements = new Map();
const typing = new TypingIndicator();
const maxCollectedMessages = 12;
const maxAttachments = 4;
const diagnostics = { received: 0, duplicates: 0, ignored: 0, missingContext: 0, invalidId: 0, lastPollAt: null, lastReceivedAt: null };
function log(message) { console.error(new Date().toISOString(), message); }
function createClient(binding) {
  const key = accountKey(binding);
  return new Weixin(binding || {}, fetch, async submission => {
    if (state.accountKey !== key) return;
    state.outgoingMessages ||= [];
    const previous = state.outgoingMessages.find(item => item.clientId === submission.clientId);
    if (previous) Object.assign(previous, submission);
    else state.outgoingMessages.push({ ...submission, accountKey: key });
    state.outgoingMessages = state.outgoingMessages.slice(-200);
    await persist();
    if (submission.status !== 'sending') log('微信回传 ' + JSON.stringify(submission));
  });
}
function safeError(error) { return error.permissionFailure || error.memoryFailure || error.mediaFailure || error.controlFailure ? error.message : error.writerBusy ? '该 Codex 会话正由桌面端占用，请释放后重发，或发送 /new 开始新会话。' : error.code ? `微信接口错误 ${error.code}` : error.message?.startsWith('Codex') ? error.message : '操作失败，请在设置里查看连接状态。'; }
async function deliver(job, text, options) { await client.send(job.sender, state.replyContext || job.context, text, options); }
function notify(job, text, field = 'receipt') {
  // Receipt I/O must not hold the receive/mutation lane or delay model execution.
  const pending = Promise.resolve(receipts.get(job.id)).then(() => deliver(job, text, { timeout: 8000 })).then(() => {
    job[field] = 'sent';
  }, error => {
    job[field] = 'unknown';
    lastError = '接收回执投递未确认，任务仍会继续；可在插件任务记录中查看。';
    log('接收回执：' + safeError(error));
  }).then(persist).catch(() => {
    lastError = '本机状态保存失败，消息处理已暂停。'; polling?.abort(); log(lastError);
  }).finally(() => { if (receipts.get(job.id) === pending) receipts.delete(job.id); });
  job[field] = 'sending';
  receipts.set(job.id, pending);
  return pending;
}
function busy(includeReceipts = false) { return worker || supplements.size > 0 || (includeReceipts && (receipts.size > 0 || typing.pending > 0)) || delivery.busy() || state.inbox.some(job => job.status === 'pending'); }
function mutate(action) {
  const pending = mutation.then(async () => { mutating = true; try { return await action(); } finally { mutating = false; } });
  mutation = pending.catch(() => {}); return pending;
}
function ownedState() { const key = accountKey(account); return { ...state, history: state.history.filter(entry => entry.accountKey === key), inbox: state.inbox.filter(job => job.accountKey === key) }; }
const delivery = new Outbox({ state: () => state, client: () => client, key: () => accountKey(account), context: job => state.replyContext || job.context, persist, receipt: id => receipts.get(id), onError: message => { lastError = message; log(message); } });
function currentScope() { return workspaceKey(current?.settings.workspace || conversationWorkspace()); }
const memoryWorker = new MemoryWorker({ state: () => state, persist, store: memory, settings: () => settings, accountKey: () => accountKey(account), foreground: () => busy(true) || closing || mutating, executable: () => process.env.CODEX_WEIXIN_CODEX, connection: async () => { const response = await (await ensureApp()).request('config/read', {includeLayers:false}, 2000); if(!response.config)throw new Error('无法读取 Codex 连接配置');return response.config; } });
function learningSource(job) {
  if (job.batch || job.localOperation || job.memoryOperation || job.operation === 'compact') return null;
  const voice = !job.text.trim() && job.media?.length === 1 && job.media[0].type === 3 ? job.attachments?.find(item => item.kind === 'voice')?.transcript : null;
  const text = job.text.trim() || voice;
  return text ? { id: job.id, text, kind: voice ? 'voice' : 'text', taskId: job.taskId, receivedAt: job.createdAt } : null;
}
async function queueLearning(job) {
  const sources = [job, ...state.inbox.filter(item => item.status === 'supplement' && item.supplementStatus === 'accepted' && item.parentTaskId === job.taskId)].map(learningSource).filter(Boolean);
  await memoryWorker.enqueue(job, sources, job.memoryScope, job.memoryRevision);
}
function retainJobs() {
  const keep = new Set(state.outbox.filter(entry => ['pending','sending'].includes(entry.status)).map(entry => entry.taskId));
  const active = state.inbox.filter(job => ['pending','running'].includes(job.status) || supplements.has(job.id) || keep.has(job.taskId));
  const recent = state.inbox.filter(job => !active.includes(job) && (!job.finishedAt || job.finishedAt > Date.now() - 7 * 86400000)).slice(-200);
  state.inbox = [...active, ...recent].sort((a, b) => a.createdAt - b.createdAt);
  state.outbox = [...state.outbox.filter(entry => ['pending','sending'].includes(entry.status)), ...state.outbox.filter(entry => !['pending','sending'].includes(entry.status)).slice(-1000)];
}
async function memoryAction(operation, job, fromVoice = false) {
  const key = accountKey(account);
  if (['add','update','delete','restore','confirm','accept','dismiss','undo'].includes(operation.action)) await memoryWorker.cancel();
  if (operation.scope === 'workspace') operation = { ...operation, scope: currentScope() };
  if (fromVoice && ['add','update','delete','restore','confirm','accept','dismiss','undo'].includes(operation.action)) {
    if (operation.action === 'confirm') return '记忆改动请用本人文字确认：/memory confirm 确认码';
    const code = String(randomInt(100000, 1000000));
    state.memoryConfirmation = { code, operation, accountKey: key, messageId: job.id, expiresAt: Date.now() + 5 * 60000 };
    await persist();
    return `语音识别到记忆改动，尚未保存。\n${JSON.stringify(operation)}\n请核对后用文字发送 /memory confirm ${code}；5 分钟有效。`;
  }
  if (operation.action === 'help') return memoryHelp;
  if (operation.action === 'cancel') { delete state.memoryConfirmation; return '已取消待确认记忆改动。'; }
  if (operation.action === 'confirm') {
    const pending = state.memoryConfirmation;
    if (!pending || pending.accountKey !== key || pending.code !== operation.code || pending.expiresAt < Date.now()) return '记忆确认码无效或已过期。';
    if (pending.operation.scope?.startsWith('workspace:') && pending.operation.scope !== currentScope()) return '工作区已切换，请切回原工作区再确认记忆。';
    const result = await memory.change(key, 'weixin:' + pending.messageId, { ...pending.operation, contextScope: currentScope(), ...(pending.operation.action === 'add' ? { source: '本人语音，已文字确认' } : {}) });
    delete state.memoryConfirmation; return result.message;
  }
  if (operation.action === 'used') {
    const active = current?.job !== job && current?.job?.accountKey === key ? current.job : null;
    const task = operation.id ? findTask(state, key, operation.id) : active || state.inbox.filter(item => item.accountKey === key && item.memoryUsed).at(-1);
    if (!task) return '暂无本轮记忆使用记录。';
    if (!Array.isArray(task.memoryUsed)) return `任务 ${task.taskId} 尚无精选记录（仍在处理输入或不执行 Codex）。`;
    return `任务 ${task.taskId} 使用 ${task.memoryUsed?.length || 0} 条记忆：\n` + (task.memoryUsed || []).map(entry => `${entry.id} ${entry.text}`).join('\n');
  }
  if (['suggestions','changes'].includes(operation.action)) {
    const document = await memory.read(key);
    return operation.action === 'suggestions' ? '待确认建议：\n' + document.suggestions.filter(item => item.expiresAt > Date.now()).map(item => `${item.id} ${item.operation.text}\n/memory accept ${item.id} 或 /memory dismiss ${item.id}`).join('\n') : '可撤销的自动变更：\n' + document.changes.map(item => `${item.id} → ${item.entryId}，/memory undo ${item.id}`).join('\n');
  }
  if (operation.action === 'list' || operation.action === 'export') {
    const document = await memory.read(key);
    if (operation.action === 'list') {
      const input = operation.query || '';
      const paging = input.match(/^--page\s+(\d+)(?:\s+([\s\S]*))?$/);
      const page = paging ? Number(paging[1]) : 1;
      const query = (paging ? paging[2] || '' : input).toLocaleLowerCase();
      const entries = document.entries.filter(entry => (entry.scope === 'global' || entry.scope === currentScope()) && `${entry.id} ${entry.text} ${entry.tags.join(' ')}`.toLocaleLowerCase().includes(query));
      const pages = Math.max(1, Math.ceil(entries.length / 10));
      if (!Number.isSafeInteger(page) || page < 1 || page > pages) return `记忆页码无效，可查看 1 到 ${pages} 页。`;
      return `记忆 ${document.entries.length}/${memory.capacity} 条，匹配 ${entries.length} 条，第 ${page}/${pages} 页\n` + entries.slice((page-1)*10,page*10).map(entry => `${entry.id} [${entry.mode}] ${entry.text}${entry.tags.length ? ' #' + entry.tags.join(' #') : ''}`).join('\n') + (pages > 1 ? '\n翻页：/memory list --page 页码，可在后面加关键词。' : '');
    }
    if (state.outbox.filter(entry => ['pending','sending'].includes(entry.status)).length >= 200) return '回传队列已满，请稍后再导出。';
    if (!['json','md'].includes(operation.format)) return '导出格式可用 json 或 md。';
    job.mediaDirectory ||= newMediaDirectory(); await mkdir(job.mediaDirectory, { recursive: true, mode: 0o700 });
    const path = job.mediaDirectory + '/weixin-memory.' + operation.format;
    await writeFile(path, exportMemory(document, operation.format), { mode: 0o600 });
    job.outputs = [{ path, name: 'weixin-memory.' + operation.format, kind: 'file', delivery: 'pending' }]; job.localOperation = true;
    return '微信助手记忆备份已准备。';
  }
  if (operation.action === 'restore' && !operation.document) return '请在 /memory restore 同一条消息附上 JSON 备份文件，或在插件设置恢复。';
  return (await memory.change(key, 'weixin:' + job.id, { ...operation, contextScope: currentScope(), ...(operation.action === 'add' ? { source: '本人微信文字' } : {}) })).message;
}

function syncTyping(run) {
  if (!run || current !== run || closing || run.finished || run.stopRequested || ['approval', 'auto-review', 'question'].includes(run.job.stage)) {
    typing.stop(run); return;
  }
  typing.start(run, run.client, run.job, () => state.replyContext || run.job.context);
}
function complete(status) { if (!current || current.settled) return; current.settled = true; current.ready.resolve(null); clearTimeout(current.timer); current.resolve(status); }
function events(event) {
  const { id, method, params = {} } = event;
  const run = current;
  if (id !== undefined) {
    if (method === 'item/tool/requestUserInput' && run && !run.stopRequested && !run.settled && params.threadId === run.threadId && (!params.turnId || !run.turnId || params.turnId === run.turnId) && run.questions) {
      void run.questions.enqueue({id,params}).catch(() => {}); return;
    }
    if (!run || params.threadId !== run.threadId || (params.turnId && run.turnId && params.turnId !== run.turnId) || run.stopRequested || !approvalMethods.has(method) || !run.approvals) {
      if (approvalMethods.has(method)) app.respond(id, method === 'item/permissions/requestApproval' ? { permissions: {}, scope: 'turn' } : { decision: 'decline' });
      else if (method === 'item/tool/requestUserInput') app.respond(id, { answers: {} });
      else app.reject(id);
      return;
    }
    void run.approvals.enqueue({ id, method, params }).catch(() => {});
    return;
  }
  if (!run || params.threadId !== run.threadId || (run.compacting && !run.submitting)) return;
  if (method === 'serverRequest/resolved') { void run.approvals?.resolved(params.requestId).catch(() => {}); void run.questions?.resolved(params.requestId).catch(() => {}); return; }
  if (method === 'turn/started') started(params.turn.id);
  if (run.turnId && params.turnId && run.turnId !== params.turnId) return;
  if (/^item\/(?:autoApprovalReview|guardianApprovalReview)\/(?:started|completed)$/u.test(method)) {
    recordAutoReview(run.job, params);
    run.job.stage = run.questions?.busy ? 'question' : run.approvals?.busy ? 'approval' : run.job.approvals?.some(item => item.status === 'auto_reviewing') ? 'auto-review' : 'executing';
    syncTyping(run);
    void persist().catch(() => { lastError = '审批状态保存失败，请检查任务记录。'; log(lastError); polling?.abort(); });
  }
  if (method === 'item/completed' && params.item?.type === 'agentMessage' && params.item.phase !== 'commentary') run.answers.set(params.item.id || 'final', params.item.text || '');
  if (run.compacting && method === 'item/completed' && params.item?.type === 'contextCompaction') run.compacted = true;
  if (method === 'turn/completed' && (!run.turnId || params.turn.id === run.turnId)) { run.completedStatus = params.turn.status; complete(params.turn.status); }
}
function started(id, run = current) {
  if (run !== current || !run || run.turnId || run.settled) return;
  run.turnId = id; run.job.stage = run.compacting ? 'compacting' : 'executing';
  run.ready.resolve(id);
  if (run.settings.timeoutMinutes) run.timer = setTimeout(() => void interrupt('达到执行时限，已请求停止。').catch(error => { lastError = safeError(error); log(lastError); }), run.settings.timeoutMinutes * 60000);
  if (run.stopRequested) void interrupt().catch(error => { lastError = safeError(error); log(lastError); });
}
async function interrupt(reason = '已请求停止当前任务。') {
  const run = current;
  if (!run) return '当前没有执行中的任务。';
  run.stopRequested = true; typing.stop(run);
  run.controller.abort(new Error('任务已停止'));
  if (!run.submitting && !run.turnId) complete('interrupted');
  await run.questions?.close('stopped');
  await run.approvals?.close('stopped');
  if (run.compacting && run.submitting && !run.turnId && !run.settled) {
    run.compactionDetached = true; complete('interrupted');
    await run.codex.close();
    return '已停止等待压缩；原生压缩结果未确认，不会自动重试。';
  }
  if (run.turnId && !run.settled) await run.codex.request('turn/interrupt', { threadId: run.threadId, turnId: run.turnId });
  return reason;
}
async function ensureApp(directory = conversationWorkspace()) {
  if (!app) {
    const instance = new Codex({ executable: process.env.CODEX_WEIXIN_CODEX, directory, onEvent(event) { if (app === instance) events(event); }, onExit() { if (app === instance) { complete('failed'); app = null; loadedThread = null; appliedPermissions = null; } } });
    app = instance;
  }
  await app.ready;
  return app;
}
function conversationWorkspace() { return ownedState().history.find(entry => entry.id === state.thread)?.workspace || state.activeWorkspace || settings.workspace; }
function permissionsStatus() {
  const desired = permissionSelection(settings);
  const actual = current?.permissions || (appliedPermissions?.threadId === state.thread ? appliedPermissions : null);
  const matches = samePermissions(desired, actual);
  const status = permissionError ? 'error' : permissionApplying ? 'applying' : matches ? 'applied' : current || worker ? 'pending' : state.thread ? 'unverified' : 'saved';
  return { desired, actual, status, error: permissionError || null, workspace: current?.settings.workspace || conversationWorkspace() };
}
async function configuredThread(codex, snapshot, threadId, {refreshSettings = false} = {}) {
  if (!refreshSettings && loadedThread === threadId && appliedPermissions?.threadId === threadId && samePermissions(snapshot, appliedPermissions) && appliedPermissions.workspace === snapshot.workspace && !permissionError) return { response: { thread: { id: threadId } }, actual: appliedPermissions };
  let result;
  try { result = await configureThreadPermissions(codex, snapshot, threadId, loadedThread === threadId); }
  catch (error) { appliedPermissions = null; permissionError = safeError(error); throw error; }
  const { response, actual } = result;
  const id = response.thread.id;
  if (app !== codex) throw Object.assign(new Error('Codex 连接已更换，权限尚未确认。'), { permissionFailure: true });
  appliedPermissions = actual; permissionError = ''; loadedThread = id;
  return { response, actual };
}
async function applyPermissionsIfIdle() {
  if (permissionApplying) return permissionApplying;
  if (!account || !state.thread || current || worker || closing || permissionError) return;
  const thread = state.thread;
  const snapshot = { ...settings, workspace: conversationWorkspace() };
  if (appliedPermissions?.threadId === thread && samePermissions(snapshot, appliedPermissions) && !permissionError) return;
  permissionApplying = (async () => {
    try {
      const codex = await ensureApp();
      if (current || worker || state.thread !== thread || closing) return;
      await configuredThread(codex, snapshot, thread);
    } catch (error) { permissionError = safeError(error); }
    finally { permissionApplying = null; }
  })();
  return permissionApplying;
}
async function switchWorkspaceSelection(next, {startNew = false, target, saveSettings = true} = {}) {
  if (permissionApplying) await permissionApplying;
  if (busy(true)) throw Object.assign(new Error('请等待执行、排队和结果回传结束后切换工作区。'), {controlFailure:true});
  if (state.collection?.messages.length) throw Object.assign(new Error('请先提交或清空暂存材料，再切换工作区。'), {controlFailure:true});
  await memoryWorker.cancel();
  const key = accountKey(account), previousSettings = settings, previousDirectory = memory.directory;
  const before = {thread:state.thread,activeWorkspace:state.activeWorkspace,workspaceSessions:state.workspaceSessions,history:state.history,collection:state.collection};
  const destination = startNew ? {identity:await workspaceIdentity(next.workspace),thread:null} : target
    ? {identity:await workspaceIdentity(next.workspace),thread:target}
    : await rememberedSession(state,key,next.workspace,settings.workspace);
  const entry = destination.thread;
  if (entry && (entry.accountKey !== key || await workspaceIdentity(entry.workspace || next.workspace) !== destination.identity)) throw Object.assign(new Error('会话不属于当前账号或工作区，未切换。'),{controlFailure:true});
  const workspace = entry?.workspace || next.workspace;
  let sourceIdentity = null;
  try { sourceIdentity = await workspaceIdentity(conversationWorkspace()); } catch { /* An unavailable source directory must not prevent leaving it. */ }
  const detach = async()=>{const previous=app;app=null;loadedThread=null;appliedPermissions=null;permissionError='';await previous?.close();};
  let settingsSaved = false, selectionChanged = false, stateSubmitting = false, recoveryFailed = false, savingSettings = false;
  try {
    if (!entry || entry.id !== state.thread || sourceIdentity !== destination.identity) await detach();
    if (entry) {
      const codex = await ensureApp(workspace);
      const {response} = await configuredThread(codex,{...next,workspace},entry.id,{refreshSettings:true});
      if (response.thread.id !== entry.id) throw new Error('Codex 恢复了不同的会话');
    }
    if (saveSettings && next.memoryDirectory !== settings.memoryDirectory) await memory.migrate(next.memoryDirectory);
    if (saveSettings) { savingSettings=true;await save('settings',next);settingsSaved=true; }
    state.history = state.history.map(item=>({...item})); selectionChanged=true;
    if (sourceIdentity && (before.thread || Object.hasOwn(state.workspaceSessions || {},sourceIdentity))) selectWorkspaceSession(state,sourceIdentity,before.thread);
    selectWorkspaceSession(state,destination.identity,entry?.id || null);
    state.thread=entry?.id || null;state.activeWorkspace=workspace;delete state.collection;
    stateSubmitting=true;await persist();
  } catch(error) {
    if(selectionChanged) {for(const [name,value] of Object.entries(before)){if(value===undefined)delete state[name];else state[name]=value;}}
    if(settingsSaved) {
      try {await save('settings',previousSettings);}
      catch {recoveryFailed=true;}
    }
    memory.directory=previousDirectory;
    await detach();
    if(stateSubmitting||recoveryFailed){connected=false;lastError=recoveryFailed?'工作区设置恢复未完成，消息接收已暂停；请重启后台并核对本机配置。':'工作区选择未能保存，原会话已保留，消息接收已暂停；请重启后台。';log(lastError);polling?.abort();}
    const recovery=recoveryFailed?'设置恢复未完成，请重启后台并核对本机配置。':stateSubmitting?'原会话保留，消息接收已暂停；请重启后台后重试。':'原会话保留；可恢复目标会话后重试，或发送 /dir 目录 --new 明确新建。';
    const reason=stateSubmitting?'本机状态保存失败':savingSettings?'本机设置保存失败':error.writerBusy?'目标会话正被其他客户端占用':safeError(error);
    throw Object.assign(new Error('工作区切换未完成：'+reason+'。'+recovery),{controlFailure:true});
  }
  if(saveSettings) {settings=next;memory.directory=next.memoryDirectory;memory.capacity=next.memoryCapacity;}
  memoryWorker.kick();return publicStatus();
}
async function compactConversation(run) {
  const job = run.job;
  job.localOperation = true; run.compacting = true;
  const finish = (phase, text) => {
    job.compaction = { ...job.compaction, phase, finishedAt: Date.now() };
    return { status: phase === 'completed' ? 'completed' : phase === 'interrupted' ? 'interrupted' : 'failed', text };
  };
  const unknown = () => finish('unknown', '会话压缩结果未确认，仍保留当前会话；不会自动重试。可发 /status '+job.taskId+' 查看记录，再决定是否重新发起。');
  try {
    if (job.targetThreadId !== state.thread || job.accountKey !== accountKey(account)) return finish('failed', '当前会话或绑定已变化，本次未提交压缩。');
    run.codex = await ensureApp();
    const { actual } = await configuredThread(run.codex, run.settings, job.targetThreadId, {refreshSettings:true});
    run.permissions = actual; run.threadId = job.threadId = job.targetThreadId;
    run.controller.signal.throwIfAborted();
    job.stage = 'compacting'; job.compaction.phase = 'submitting'; await persist();
    run.controller.signal.throwIfAborted();
    run.submitting = true;
    const submission = run.codex.request('thread/compact/start', { threadId: run.threadId }).then(async () => {
      if (!run.settled) { job.compaction.phase = 'running'; await persist(); }
    });
    // The empty RPC reply is admission only; native lifecycle events establish completion.
    await Promise.race([submission, run.done]);
    const status = await run.done;
    if (status === 'completed' && run.compacted) return finish('completed', '当前会话上下文已压缩。仍是原来的会话，可以直接继续聊天；助手记忆和工作目录保持不变。');
    if (run.compactionDetached) return unknown();
    if (status === 'interrupted' && !run.compacted) return finish('interrupted', '本次会话压缩已停止，未确认生成压缩结果；仍可继续当前会话，不会自动重试。');
    if (status === 'failed' && run.completedStatus === 'failed' && !run.compacted) return finish('failed', '会话压缩失败，当前会话仍保持选中。未自动重试，可稍后重新发送 /compact。');
    return unknown();
  } catch (error) {
    if (run.completedStatus === 'completed' && run.compacted) return finish('completed', '当前会话上下文已压缩，仍可在原会话继续聊天。');
    if (run.compactionDetached || (run.submitting && error.rpcCode === undefined)) { await run.codex?.close(); return unknown(); }
    if (run.stopRequested) return finish('interrupted', '本次压缩已停止，尚未提交原生压缩请求。');
    return finish('failed', error.rpcCode === -32601 ? '当前 Codex 不支持原生会话压缩，请升级 Codex CLI 后再试。当前会话保留。' : '本次未能完成会话压缩：'+safeError(error)+'。不会自动重试。');
  }
}

async function execute(job) {
  if (permissionApplying) await permissionApplying;
  const selected = ownedState().history.find(entry => entry.id === state.thread);
  const snapshot = { ...settings, workspace: selected?.workspace || conversationWorkspace() };
  const done = Promise.withResolvers();
  const run = { job, client, settings: snapshot, resolve: done.resolve, ready: Promise.withResolvers(), followUps: Promise.resolve(), answers: new Map(), settled: false, controller: new AbortController() };
  run.done = done.promise;
  current = run;
  syncTyping(run);
  try {
    if (job.operation === 'compact') return await compactConversation(run);
    let memorySnapshot;
    try { memorySnapshot = await memory.read(job.accountKey); } catch (error) { job.memoryError = safeError(error); }
    job.memoryRevision = memorySnapshot?.revision; job.memoryScope = workspaceKey(snapshot.workspace);
    job.stage = 'media';
    job.mediaDirectory ||= newMediaDirectory();
    await persist();
    const input = job.preparedInput || await prepareTaskInput(job, snapshot, client, run.controller.signal);
    await persist();
    run.controller.signal.throwIfAborted();
    if (job.memoryOperation?.action === 'restore') {
      const backup = job.attachments.find(item => item.kind === 'file');
      if (!backup) throw Object.assign(new Error('未收到可用 JSON 备份文件，记忆未修改'), { memoryFailure: true });
      if ((await stat(backup.path)).size > 4 * 1024 * 1024) throw Object.assign(new Error('记忆备份超过 4 MB，记忆未修改'), { memoryFailure: true });
      const document = await readFile(backup.path, 'utf8');
      const text = await mutate(() => memoryAction({ action: 'restore', document }, job));
      return { status: 'completed', text };
    }
    const voiceText = !job.batch && !job.text.trim() && job.media?.length === 1 ? job.attachments.find(item => item.kind === 'voice')?.transcript : null;
    if (voiceText && (naturalControl(voiceText) || /^\/(?:model|effort|reasoning|dir|search|preview|rename|answer|use|new)(?:\s|$)/u.test(voiceText))) {job.localOperation=true;return {status:'completed',text:'识别到会话控制，请核对后单独发送文字：'+(naturalControl(voiceText)||voiceText)};}
    if (voiceText && isCompactCommand(voiceText)) { job.localOperation = true; return { status: 'completed', text: '压缩会话请单独发送文字 /compact 或“压缩当前会话”，语音不会自动触发。' }; }
    if (voiceText && isQuotaCommand(voiceText.trim())) { job.localOperation = true; return { status: 'completed', text: await queryQuota() }; }
    const operation = voiceText ? parseMemoryCommand(voiceText) : null;
    if (operation) { job.memoryOperation = operation; return { status: 'completed', text: await mutate(() => memoryAction(operation, job, true)) }; }
    const query = [job.text, ...job.attachments.filter(item => item.kind === 'voice').map(item => item.transcript || '')].join('\n');
    const selectedMemory = memorySnapshot ? selectMemory(memorySnapshot, query, job.memoryScope) : { entries: [], characters: 0 };
    job.memoryUsed = selectedMemory.entries; job.memoryCharacters = selectedMemory.characters; job.stage = 'executing';
    await persist();
    const codex = await ensureApp();
    run.codex = codex;
    const { response, actual } = await configuredThread(codex, snapshot, state.thread);
    run.permissions = actual;
    if (!state.thread) {
      state.thread = response.thread.id;
      state.history.unshift({ id: state.thread, title: (job.text || '微信媒体任务').slice(0, 80), createdAt: Date.now(), workspace: snapshot.workspace, accountKey: job.accountKey });
      state.activeWorkspace=snapshot.workspace;
      selectWorkspaceSession(state,await workspaceIdentity(snapshot.workspace),state.thread);
      retainWorkspaceHistory(state);loadedThread=state.thread;await persist();
    }
    run.controller.signal.throwIfAborted();
    job.threadId = state.thread;
    const entry = state.history.find(item => item.id === state.thread);
    if (entry) {
      entry.updatedAt = Date.now();
      if (!entry.title || entry.title === '微信媒体任务') entry.title = (job.text || job.attachments?.find(item => item.transcript)?.transcript || '微信媒体任务').slice(0, 80);
    }
    await persist();
    run.threadId = state.thread;
    run.approvals = new ApprovalQueue({ job, codex, deliver: (text, options) => deliver(job, text, options), persist,
      changed: busy => { if (!run.settled) job.stage = run.questions?.busy ? 'question' : busy ? 'approval' : job.approvals?.some(item => item.status === 'auto_reviewing') ? 'auto-review' : 'executing'; syncTyping(run); },
      failed: () => {
        lastError = '审批状态保存或处理失败，请查看任务记录；不会自动批准。'; log(lastError); polling?.abort();
        if (!run.stopRequested && current === run) void interrupt('审批处理失败，已请求停止本轮。').catch(() => log('审批失败后未能确认停止，请检查 Codex 连接。'));
      },
    });
    run.questions = new QuestionQueue({ job, codex, deliver:(text,options)=>deliver(job,text,options), persist,
      changed:()=>{if(!run.settled)job.stage=run.questions?.busy?'question':run.approvals?.busy?'approval':'executing';syncTyping(run);},
      failed:()=>{lastError='问题状态保存或提交失败，已请求停止本轮；不会代选答案。';log(lastError);polling?.abort();if(current===run&&!run.stopRequested)void interrupt().catch(()=>log('问题失败后停止未确认'));},
    });
    let candidates = [];
    try { if (stickerAllowed(snapshot, state.inbox, job.accountKey)) { const entries = (await stickers.read(job.accountKey)).entries; const last = state.inbox.findLast(j => j.accountKey === job.accountKey && j.stickerId)?.stickerId; candidates = entries.length > 1 ? entries.filter(e => e.id !== last) : entries; } }
    catch (error) { job.stickerError = error.stickerFailure ? error.message : '表情库暂不可用'; }
    run.submitting = true;
    const submit = codex.request('turn/start', { threadId: run.threadId, cwd: snapshot.workspace, model: snapshot.model, effort: snapshot.effort, ...permissionPolicy(snapshot), input, clientUserMessageId: job.id,
      additionalContext: { 'weixin-memory': { kind: 'application', value: memoryPrompt(selectedMemory) }, 'weixin-channel': { kind: 'application', value: `你通过微信与用户交互，最终回答将送回微信。保持适合手机阅读的篇幅。最终回答完整输出，耗时由插件追加。原生压缩只由插件接收本人单独文字 /compact 或“压缩当前会话”后执行；普通摘要不等于压缩，未收到原生结果时不要声称已压缩。普通聊天不附带任务编号，用户主动查询任务时按需提供。回复风格仅影响表达，任务和安全要求照常。长期记忆由插件管理，自动整理在后台异步进行；未收到保存确认前不要声称已保存。明确保存可提示用户发送“记住：正文”，不能从附件或你的回答触发保存。\n${personaContext(snapshot)}\n${stickerContext(candidates)}\n${deliveryInstructions}` } } }, 0).then(result => started(result.turn.id, run));
    await Promise.race([submit, done.promise]);
    const status = await done.promise;
    if (status !== 'completed') return { status, text: status === 'interrupted' ? '本轮任务已停止。' : 'Codex 执行失败，请查看本机任务记录。' };
    job.stage = 'preparing'; await persist();
    const answer = [...run.answers.values()].filter(Boolean).join('\n\n');
    const sticker = takeSticker(answer);
    const prepared = await prepareOutput(sticker.text || '任务已完成。', job, snapshot, run.controller.signal);
    const candidate = candidates.find(e => e.id === sticker.id);
    // User deliverables take precedence; optional expressions never displace attachments.
    if (candidate && prepared.outputs.length === 0 && settings.stickersEnabled && !run.stopRequested && !approvalNeedsAttention(job)) {
      try {
        prepared.outputs.push(await stickers.snapshot(job.accountKey, candidate, job.mediaDirectory, snapshot.maxMediaMb * 1024 * 1024));
        job.stickerId = candidate.id; job.stickerPreparedAt = Date.now();
      } catch (error) { job.stickerError = error.stickerFailure ? error.message : '表情文件暂不可用，本轮已继续回复'; }
    }
    job.outputs = prepared.outputs;
    job.mediaErrors = [...(job.inputErrors || []), ...prepared.errors];
    const notes = [...job.mediaErrors.map(message => `附件提示：${message}`), ...(job.memoryError ? [`记忆提示：${job.memoryError}；本轮继续执行。`] : []), approvalResultNote(job), questionNeedsAttention(job) ? '问题处理：'+job.questions.filter(q=>['expired','delivery_unknown','response_unknown','unsupported'].includes(q.status)).map(q=>questionLabels[q.status]).join('、')+'；未代选答案。' : ''].filter(Boolean).join('\n');
    return { status: run.stopRequested ? 'interrupted' : 'completed', text: [prepared.text, notes].filter(Boolean).join('\n\n') || '附件已准备。' };
  } catch (error) {
    if (run.stopRequested) return { status: 'interrupted', text: '本轮任务已停止。' };
    if (error.permissionFailure) permissionError = error.message;
    throw error;
  } finally {
    run.finished = true; typing.stop(run);
    run.settled = true;
    run.ready.resolve(null);
    // Resolve the old turn's admissions before starting another task. Prepared
    // follow-ups can then safely join the normal queue without overtaking it.
    await run.followUps;
    clearTimeout(run.timer);
    await run.questions?.close(run.stopRequested ? 'stopped' : 'finished');
    await run.approvals?.close(run.stopRequested ? 'stopped' : 'finished');
    current = null;
  }
}
async function supplement(run, job) {
  const turnId = await run.ready.promise;
  const active = () => current === run && !run.settled && !run.stopRequested && run.codex === app;
  const finish = async (status, text) => {
    job.supplementStatus = status; job.result = text; job.finishedAt = Date.now();
    await persist();
    notify(job, text, 'supplementReceipt');
  };
  if (run.stopRequested || closing) return finish('rejected', '原任务已停止，这条补充未提交。');
  try {
    job.supplementStatus = 'preparing'; job.mediaDirectory ||= newMediaDirectory(); await persist();
    job.preparedInput = await prepareInput(job, run.settings, client, run.controller.signal);
    await persist();
    if (job.inputErrors.length && !job.text.trim() && !job.attachments.length) return finish('rejected', '未能读取这条补充的附件，请核对后重新发送。');
    const voiceText = !job.text.trim() && job.media?.length === 1 ? job.attachments.find(item => item.kind === 'voice')?.transcript : null;
    if (voiceText && (naturalControl(voiceText) || /^\/(?:model|effort|reasoning|dir|search|preview|rename|answer|use|new)(?:\s|$)/u.test(voiceText))) { job.localOperation=true;return finish('local','识别到会话控制，请核对后单独发送文字：'+(naturalControl(voiceText)||voiceText)); }
    if (voiceText && isCompactCommand(voiceText)) { job.localOperation = true; return finish('local', '压缩会话请单独发送文字 /compact 或“压缩当前会话”。'); }
    if (voiceText && isQuotaCommand(voiceText.trim())) { job.localOperation = true; return finish('local', await queryQuota()); }
    const operation = voiceText ? parseMemoryCommand(voiceText) : null;
    if (operation) {
      job.memoryOperation = operation;
      const result = await mutate(() => memoryAction(operation, job, true));
      if (!job.localOperation) return finish('local', result);
      Object.assign(job, { status: 'completed', stage: 'result-ready', result, finishedAt: Date.now(), delivery: 'pending' });
      delete job.supplementStatus;
      queueResult(state, job); await persist(); void delivery.drain();
      notify(job, '备份已准备，加入回传队列。', 'supplementReceipt'); return;
    }
    if (run.stopRequested || closing) return finish('rejected', '原任务已停止，这条补充未提交。');
    if (turnId && active()) {
      job.supplementStatus = 'sending'; await persist();
      // Recheck after disk I/O. Never steer a replacement turn or resubmit an
      // ambiguous RPC as a new task: either could execute the same input twice.
      if (active()) {
        try {
          await run.codex.request('turn/steer', { threadId: run.threadId, expectedTurnId: turnId, input: job.preparedInput, clientUserMessageId: job.id });
        } catch (error) {
          if (error.rpcCode !== -32600 || error.rpcMessage !== 'no active turn to steer') {
            return finish(error.rpcCode === undefined ? 'unknown' : 'rejected', error.rpcCode === undefined
              ? '暂未确认补充是否送达，请查看本轮结果；不会自动重发。'
              : '本轮未接收这条补充，请核对后重新发送。');
          }
          // The server explicitly confirmed that this turn did not take input.
          return queueFollowUp(job);
        }
        return finish('accepted', ['已补充到正在运行的这一轮。', ...job.inputErrors.map(message => '附件提示：' + message)].join('\n'));
      }
    }
    if (run.stopRequested || closing) return finish('rejected', '原任务已停止，这条补充未提交。');
    return queueFollowUp(job);
  } catch (error) {
    if (job.supplementStatus === 'sending') throw error;
    return finish('rejected', run.stopRequested || closing ? '原任务已停止，这条补充未提交。' : '未能处理这条补充的内容或附件，请核对后重新发送。');
  }
}
async function queueFollowUp(job) {
  job.status = 'pending'; delete job.supplementStatus;
  await persist();
  notify(job, '原轮次已结束，这条消息已转为独立任务，按顺序处理。', 'supplementReceipt');
}
function scheduleSupplement(run, job, admitted) {
  // Observe admission failures immediately even when an older media input is
  // still being prepared, then surface them in the same serial processing lane.
  const admission = admitted.then(() => null, error => error);
  const pending = run.followUps.then(async () => { const error = await admission; if (error) throw error; await supplement(run, job); }).catch(() => {
    lastError = '补充状态保存失败，消息处理已暂停；请核对原任务，勿重复提交。'; log(lastError); polling?.abort();
  }).finally(() => { supplements.delete(job.id); });
  run.followUps = pending; supplements.set(job.id, pending);
}
async function drain() {
  if (worker || closing) return;
  worker = true;
  try {
    while (account && !closing) {
      const job = state.inbox.find(item => item.status === 'pending' && item.accountKey === accountKey(account));
      if (!job) break;
      job.status = 'running'; job.startedAt = Date.now(); await persist();
      let answer;
      try { const outcome = await execute(job); answer = outcome.text; job.status = outcome.status; }
      catch (error) { answer = safeError(error); job.status = 'failed'; lastError = answer; log(answer); }
      job.finishedAt = Date.now(); job.result = resultWithDuration(answer, job);
      const entry = state.history.find(item => item.id === job.threadId);
      if (entry) entry.updatedAt = job.finishedAt;
      job.delivery = 'pending'; job.stage = 'result-ready';
      queueResult(state, job);
      await persist();
      void delivery.drain();
      try { await queueLearning(job); } catch { log('后台记忆整理排队失败，前台任务结果已保存。'); }
    }
  } catch (error) { lastError = '本机状态保存失败，消息处理已暂停。'; log(lastError); polling?.abort(); }
  finally { worker = false; await applyPermissionsIfIdle(); memoryWorker.kick(); }
}
function taskSummary(task) {
  if (task.status === 'supplement') return `${taskState(task)}\n原任务：${task.parentTaskId}\n接收回执：${task.receipt === 'sent' ? '已提交发送' : task.receipt === 'sending' ? '发送中' : '投递未确认'}\n补充确认：${({ sent: '已提交发送', sending: '发送中', unknown: '投递未确认' })[task.supplementReceipt] || '尚未发送'}`;
  const initial = state.outbox.find(entry => entry.taskId === task.taskId && entry.accountKey === task.accountKey && entry.kind === 'initial');
  const latest = state.outbox.filter(entry => entry.taskId === task.taskId && entry.accountKey === task.accountKey && entry.kind === 'resend').at(-1);
  const labels = { pending: '排队中', sending: '回传中', sent: '已提交发送', partial: '部分失败或未确认', unknown: '投递未确认', failed: '失败' };
  const parts = initial?.parts;
  const text = parts ? parts.some(part => part.delivery === 'unknown') ? '投递未确认' : parts.every(part => part.delivery === 'sent') ? '已提交发送' : '等待或正在回传' : ({ sent: '已提交发送', partial: '已提交发送', unknown: '投递未确认', pending: '等待回传', sending: '回传中' })[task.delivery] || '尚未回传';
  return `${taskState(task)}\n文字：${text}` + (latest ? `\n最近一次明确重发：${labels[latest.status]}` : '');
}
async function queryQuota() {
  try { return formatQuota(await (await ensureApp()).request('account/rateLimits/read', {})); }
  catch { return '本次额度查询失败，未获取实时数据。请检查 Codex 登录和连接后，再发送 /quota；不会用历史余额代替。'; }
}
const chatControls = new ChatControls({state:()=>state,settings:()=>settings,key:()=>accountKey(account),owned:ownedState,workspace:conversationWorkspace,codex:ensureApp,
  save:body=>action(body.workspace!==undefined?'switchWorkspace':'save',body),run:(text,job)=>controlMessage({...job,text})});
async function controlMessage(job) {
  const original = job.text.trim();
  const text = naturalControl(original) || original;
  const answer = text.match(/^\/answer\s+(\d{6})\s+([\s\S]+)$/u);
  if(answer)return current?.questions ? current.questions.answer(answer[1],answer[2].trim()) : '回答编号无效或已过期。';
  if(current?.questions?.matches(text))return current.questions.answer(null,text);
  const controlled = await chatControls.handle(text,job);
  if(controlled !== null)return controlled;
  if (isQuotaCommand(text) && !job.media?.length) {
    return queryQuota();
  }
  if (isCompactCommand(text)) {
    if (current?.compacting || state.inbox.some(item => item.operation === 'compact' && ['pending','running'].includes(item.status))) return '当前会话正在压缩，不会重复提交。完成后可继续聊天。';
    if (busy() || permissionApplying) return '请等待执行、排队和结果回传结束，再发送 /compact；正在执行的任务不会被中断。';
    if (state.collection?.messages.length) return '请先用 /analyze 提交暂存材料，或 /discard 清空，再压缩会话。';
    if (!state.thread) return '当前还没有可压缩的会话，请先聊一轮再发送 /compact。';
    await memoryWorker.cancel();
    job.operation = 'compact'; job.targetThreadId = state.thread; job.compaction = {phase:'prepared'};
    return null;
  }
  if (text === '/help') return '直接发送文字、图片、语音、视频或文件即可派任务。\n/status [编号] 查看连接或单任务\n/quota 查询当前 Codex 额度\n/tasks [页码] 查看最近任务编号\n/result 编号 取回结果\n/result 编号 attachments [附件编号] 明确重发附件\n/collect 开始暂存材料\n/analyze [问题] 整批提交独立任务\n/discard 清空并结束收集\n/memory 查看记忆命令\n/stop 停止当前任务\n/compact 压缩当前会话，保留会话继续聊\n/new 开始新会话\n/model 选择独立模型\n/effort 设置推理强度\n/dir 选择已登记工作区\n/search 关键词 搜索会话\n/preview [序号] 预览会话\n/rename [序号] 新名称\n/answer 问题码 回答\n/list [页码] 查看会话\n/use 序号或会话ID 切换\n/history 同 /list\n/approve 验证码 批准权限\n/reject 验证码 拒绝权限';
  const memoryCommand = parseMemoryCommand(text);
  if (memoryCommand) return memoryAction(memoryCommand, job);
  if (text === '/collect') {
    if (state.collection) return `正在收集，已有 ${state.collection.messages.length} 条材料。发 /analyze 提交，或 /discard 清空。`;
    state.collection = { accountKey: job.accountKey, messages: [], createdAt: Date.now() };
    return '已开始收集。发完后用 /analyze 问题 提交独立任务，或 /discard 清空；后台重启会保留材料。';
  }
  if (text === '/discard') {
    const existed = Boolean(state.collection); delete state.collection;
    return existed ? '已清空暂存材料并结束收集。' : '当前没有暂存材料。';
  }
  if (/^\/analyze(?:\s|$)/u.test(text)) return null;
  const tasksCommand = text.match(/^\/tasks(?:\s+([\s\S]*))?$/);
  if (tasksCommand) {
    const tasks = ownedState().inbox.slice().reverse();
    const page = tasksCommand[1] === undefined ? 1 : Number(tasksCommand[1]);
    const pages = Math.max(1, Math.ceil(tasks.length / 10));
    if (!Number.isSafeInteger(page) || page < 1 || page > pages) return `任务页码无效，可查看 1 到 ${pages} 页，例如 /tasks 1。`;
    if (!tasks.length) return '暂无任务记录。直接发送任务后，可用 /tasks 查看编号与状态。';
    const rows = tasks.slice((page - 1) * 10, page * 10).map(task => `${task.taskId} · ${taskState(task)}\n${[...(task.text || '媒体任务').replace(/\s+/g, ' ')].slice(0, 60).join('')}`);
    return `任务列表 ${page}/${pages}\n\n${rows.join('\n\n')}\n\n/status 编号 查看进度\n/result 编号 取回结果` + (pages > 1 ? '\n翻页：/tasks 页码' : '');
  }
  const detail = text.match(/^\/status\s+(\S+)$/);
  if (detail) { const task = findTask(state, accountKey(account), detail[1]); return task ? `${task.taskId} · ${taskSummary(task)}\n${(task.text || '媒体任务').slice(0,80)}` : '未找到该任务，或记录已过期。'; }
  const result = text.match(/^\/result\s+(\S+)(?:\s+(attachments|附件)(?:\s+(\d+|all|全部))?)?$/);
  if (result) {
    const task = findTask(state, accountKey(account), result[1]);
    if (!task) return '未找到该任务，或记录已过期。';
    if (task.status === 'supplement') return `${task.taskId} · ${taskSummary(task)}\n${task.result || '补充仍在处理中。'}\n/result ${task.parentTaskId} 查看原任务结果与附件。`;
    if (!task.result) return `${task.taskId} · ${taskState(task)}，尚无可取回的结果。`;
    const available = await Promise.all((task.outputs || []).map(attachmentState));
    if (result[2]) {
      const indexes = result[3] && !['all','全部'].includes(result[3]) ? [Number(result[3]) - 1] : (task.outputs || []).map((_, index) => index);
      if (!indexes.length || indexes.some(index => available[index] !== '可重发')) return '所选附件已过期、缺失或编号无效；文字结果仍可用 /result 编号 取回。';
      if (state.outbox.filter(entry => ['pending','sending'].includes(entry.status)).length >= 200) return '回传队列已满，请稍后再明确请求重发。';
      queueResult(state, task, { kind: 'resend', indexes });
      await persist(); void delivery.drain();
      return `${task.taskId}：已按你的明确请求加入附件重发队列，不会重新执行任务。`;
    }
    return `${task.taskId} · ${taskSummary(task)}\n${task.result}\n` + (task.outputs || []).map((output,index) => `附件 ${index + 1} ${output.name || output.kind}：${available[index]}；原状态 ${output.delivery}`).join('\n') + (available.length ? `\n重发附件：/result ${task.taskId} attachments [编号]` : '');
  }
  if (text === '/status' || text === '/ping') return `微信已连接\n当前会话 ${state.history.find(entry => entry.id === state.thread)?.title || '新会话（待首次任务）'}\n模型 ${settings.model} · ${settings.effort}\n工作目录 ${conversationWorkspace()}\n权限 ${permissionSummary(permissionsStatus().actual || permissionSelection(settings))}${permissionsStatus().status !== 'applied' ? '（' + ({pending:'下轮生效',saved:'新会话创建时核对',unverified:'尚未核对',applying:'应用中',error:'应用未成功'})[permissionsStatus().status] + '）' : ''}\n消息处理 ${settings.messageMode === 'steer' ? '运行中补充' : '逐条处理'}\n正在执行 ${current ? '是' : '否'}\n等待回答 ${current?.questions?.busy ? '是' : '否'}\n上下文压缩 ${current?.compacting ? '进行中' : '否'}\n回传结果 ${delivery.busy() ? '是' : '否'}\n排队 ${state.inbox.filter(x => x.status === 'pending').length}\n${state.collection ? `暂存 ${state.collection.messages.length}/${maxCollectedMessages} 条，发 /analyze 提交或 /discard 清空\n` : ''}时限 ${settings.timeoutMinutes || '不限'}${settings.timeoutMinutes ? ' 分钟' : ''}\n任务编号与列表：/tasks`;
  if (text === '/stop') return current ? interrupt() : delivery.busy() ? '当前没有执行中的任务，已生成的结果仍按顺序回传。' : '当前没有执行中的任务。';
  if (text === '/new') {
    await memoryWorker.cancel();
    if (state.collection?.messages.length) return '请先用 /analyze 提交暂存材料，或 /discard 清空，再开始新会话。';
    if (busy()) return '请先等待执行和排队任务结束（包含结果回传），再开始新会话。/stop 只停止当前任务。';
    if(permissionApplying)await permissionApplying;
    const workspace=conversationWorkspace(),identity=await workspaceIdentity(workspace);
    if (loadedThread && app) { await app.request('thread/unsubscribe', { threadId: loadedThread }); loadedThread = null; }
    selectWorkspaceSession(state,identity,null);state.activeWorkspace=workspace;
    state.thread = null; appliedPermissions = null; permissionError = ''; delete state.collection; await persist(); return '已开始新会话，下一条任务使用新的上下文。';
  }
  const list = text.match(/^\/(?:list|history)(?:\s+(.*))?$/);
  if (list) {
    const page = list[1] === undefined ? 1 : Number(list[1]);
    const history = listHistory(ownedState(), current?.threadId).history;
    const pages = Math.max(1, Math.ceil(history.length / 10));
    if (!Number.isSafeInteger(page) || page < 1 || page > pages) return `页码无效，请发送 /list 1 到 /list ${pages}。`;
    if (!history.length) return '暂无历史。直接发送任务会创建会话。';
    // Pin displayed numbers until the next list request; activity may change meanwhile.
    state.sessionChoices = history.map(entry => entry.id);
    const rows = history.slice((page - 1) * 10, page * 10).map((entry, index) => `${(page - 1) * 10 + index + 1}. ${entry.current ? '【当前】' : ''}${entry.title}\nID ${entry.id}\ncodex://threads/${entry.id}`);
    return `会话列表 ${page}/${pages}\n\n${rows.join('\n\n')}\n\n发送 /use 序号 切换，也支持完整 ID 或唯一 ID 前缀（至少 6 位）。`;
  }
  const use = text.match(/^\/use(?:\s+(.*))?$/);
  if (use) {
    await memoryWorker.cancel();
    if (state.collection?.messages.length) return '请先用 /analyze 提交暂存材料，或 /discard 清空，再切换会话。';
    if (busy()) return '请先等待执行和排队任务结束（包含结果回传），再切换会话。/stop 只停止当前任务。';
    const selector = use[1]?.trim();
    if (!selector) return '用法：/list 查看会话，再发送 /use 2；也支持完整会话 ID。';
    let candidates = ownedState().history.filter(entry => entry.id === selector);
    if (!candidates.length && /^\d+$/.test(selector)) candidates = ownedState().history.filter(entry => entry.id === state.sessionChoices?.[Number(selector) - 1]);
    if (!candidates.length && selector.length >= 6) candidates = ownedState().history.filter(entry => entry.id.startsWith(selector));
    if (candidates.length !== 1) return candidates.length ? 'ID 前缀匹配多个会话，请使用完整 ID。' : '未找到该会话，请发送 /list 后重新选择。';
    const target = candidates[0];
    if (target.id === state.thread) {selectWorkspaceSession(state,await workspaceIdentity(target.workspace||settings.workspace),target.id);return `已在当前会话：${conversationPreview(ownedState(),target.id)}`;}
    const workspace = target.workspace || settings.workspace;
    try { await validateSettings({ ...settings, workspace }); }
    catch { return '该会话的工作目录不可用，请恢复目录后再切换。'; }
    await switchWorkspaceSelection({...settings,workspace},{target,saveSettings:false});
    return `已切换到：${conversationPreview(ownedState(),target.id)}\n后续消息将继续此会话。`;
  }
  const match = text.match(/^\/(approve|reject)\s+(\d{6})$/);
  if (match) {
    return current?.approvals ? current.approvals.respond(match[2], match[1] === 'approve') : '批准码无效或已过期。';
  }
  if (/^\/[a-z]+(?:\s|$)/i.test(text)) return '未知命令或格式不正确，请发送 /help。';
  return null;
}
async function receive(raw) {
  const job = incoming(raw);
  if (!job || job.sender !== account?.owner) { diagnostics.ignored++; return; }
  diagnostics.received++; diagnostics.lastReceivedAt = Date.now();
  if (!job.id) { diagnostics.invalidId++; lastError = '入站消息缺少编号，已跳过，请重新发送。'; log(lastError); return; }
  if (state.seen.includes(job.id)) { diagnostics.duplicates++; return; }
  if (job.context) state.replyContext = job.context;
  job.context ||= state.replyContext;
  if (!job.context) { diagnostics.missingContext++; lastError = '入站消息缺少回复凭证，已跳过，请重新发送。'; log(lastError); return; }
  job.accountKey = accountKey(account); job.taskId = taskId(job.accountKey, job.id, state.inbox); job.maxMediaMb = settings.maxMediaMb;
  let result = null;
  if (!job.hasMedia) {
    try { result = await controlMessage(job); }
    catch (error) { result = safeError(error); lastError = result; log(result); }
  }
  if (result === null && job.hasMedia && job.text.trim()) {
    const command = parseMemoryCommand(job.text);
    if (command?.action === 'restore' && job.media?.length === 1 && job.media[0].type === 4) job.memoryOperation = command;
    else if (command) result = '记忆操作请单独发送文字；仅 /memory restore 可同时附一份 JSON 备份。';
    else if (naturalControl(job.text) || /^[MWC]\d+$/u.test(job.text.trim())) result = '控制操作请单独发送文字，不要附带图片或文件。';
    else if (isCompactCommand(job.text)) result = '压缩指令请单独发送文字，不要附带文件或图片。';
    else if (/^\/[a-z]+(?:\s|$)/i.test(job.text.trim())) result = '控制指令请单独发送文字；材料请先发送，再用 /analyze 提交。';
  }
  if (result === null && !job.text.trim() && !job.media?.length) result = '未能识别消息内容，请发送文字、图片、语音、视频或文件。';
  if (result === null && (job.media?.length || 0) > maxAttachments) result = '单条消息最多处理 4 个附件，请拆分发送。';
  const analyze = !job.hasMedia && job.text.trim().match(/^\/analyze(?:\s+([\s\S]*))?$/u);
  if (result === null && analyze) {
    const question = analyze[1]?.trim();
    const messages = state.collection?.messages || [];
    if (!messages.length && !question) result = '没有待分析的材料。可先发 /collect，或发 /analyze 加上问题。';
    else { job.text = question || '请分析以下材料。'; job.batch = true; job.inputs = messages; }
  } else if (result === null && state.collection && !job.memoryOperation && job.operation !== 'compact') {
    const messages = state.collection.messages;
    if (messages.length >= maxCollectedMessages) result = '已收集 12 条，请先用 /analyze 提交本批，或 /discard 清空。';
    else if (messages.reduce((sum, source) => sum + source.media.length, 0) + job.media.length > maxAttachments) result = '一批最多 4 个附件，请先用 /analyze 提交本批。';
    else {
      messages.push({ id: job.id, text: job.text, media: job.media });
      result = `已收集 ${messages.length} 条材料。发 /analyze 问题 提交。`;
    }
  }
  if (result === null && state.inbox.filter(x => ['pending', 'running'].includes(x.status) || supplements.has(x.id)).length >= 6) result = '任务队列已满，请稍后发送。';
  if (result === null && state.outbox.filter(entry => ['pending','sending'].includes(entry.status)).length >= 200) result = '结果回传积压，请稍后再发送任务。';
  const target = result === null && !job.operation && !job.batch && !job.memoryOperation && settings.messageMode === 'steer'
    && current && !current.compacting && !current.settled && !current.stopRequested && current.job.accountKey === job.accountKey
    && !state.inbox.some(item => item.status === 'pending') ? current : null;
  if (target && supplements.size >= 4) result = '待发送的补充已满，请稍后再发。';
  const isSupplement = target && result === null;
  if (job.localOperation) {
    Object.assign(job, { status: 'completed', stage: 'result-ready', receipt: 'sending', delivery: 'pending', createdAt: Date.now(), finishedAt: Date.now(), result });
    state.inbox.push(job); queueResult(state, job);
    result = '备份已准备，加入回传队列。';
  } else if (result === null) {
    memoryWorker.preempt();
    retainJobs();
    Object.assign(job, { status: isSupplement ? 'supplement' : 'pending', receipt: 'sending', createdAt: Date.now() });
    if (isSupplement) { job.parentTaskId = target.job.taskId; job.supplementStatus = 'pending'; }
    state.inbox.push(job);
    if (job.batch) delete state.collection;
  }
  state.seen.push(job.id); state.seen = state.seen.slice(-10000);
  // Admission and deduplication are durable before any reply or task execution.
  const admission = isSupplement ? Promise.withResolvers() : null;
  if (admission) scheduleSupplement(target, job, admission.promise);
  try { await persist(); } catch (error) { admission?.reject(error); throw error; }
  notify(job, result ?? (isSupplement ? '已接收，正在补充当前任务。' : worker ? '已接收，正在本会话中排队。' : job.operation === 'compact' ? '已接收，正在压缩当前会话。完成后仍在原会话继续。' : receiptText(settings)));
  if (isSupplement) admission.resolve();
  else if (result === null) void drain();
  if (job.localOperation) void delivery.drain();
}
function connect() {
  polling?.abort();
  if (!account || closing) return;
  const controller = new AbortController(); polling = controller;
  void (async () => {
    let failures = 0;
    while (!controller.signal.aborted) {
      try {
        const batch = await client.updates(state.cursor, controller.signal);
        if (controller.signal.aborted) break;
        connected = true; failures = 0; diagnostics.lastPollAt = Date.now();
        for (const message of batch.msgs || []) {
          if (controller.signal.aborted) break;
          const pending = mutate(() => controller.signal.aborted ? undefined : receive(message));
          await pending;
        }
        if (controller.signal.aborted) break;
        if (batch.get_updates_buf) { state.cursor = batch.get_updates_buf; await persist(); }
        await delay(300, undefined, { signal: controller.signal });
      } catch (error) {
        if (controller.signal.aborted) break;
        connected = false;
        lastError = safeError(error); log(lastError);
        if (error.code === -14 || error.code === 401 || error.code === 403) { lastError = '微信授权失效或被限制，请在设置里重新连接。'; break; }
        await delay(Math.min(30000, 1000 * 2 ** Math.min(++failures, 5)), undefined, { signal: controller.signal }).catch(() => {});
      }
    }
  })().catch(() => { if (!controller.signal.aborted) { connected = false; lastError = '消息接收已停止，请检查本机日志。'; log(lastError); } });
  void delivery.drain(); void drain(); memoryWorker.kick();
}
async function login() {
  if (account) throw new Error('已有微信绑定，请先断开当前微信再绑定');
  if (busy(true)) throw new Error('请等待任务结束后再绑定微信');
  if (session?.active) throw new Error('已有扫码登录进行中，请先取消或等待结束');
  const wx = new Weixin();
  const qr = await wx.qr();
  if (!qr.qrcode || !qr.qrcode_img_content) throw new Error('微信未返回可用二维码');
  const login = { active: true, status: 'wait', image: await QRCode.toDataURL(qr.qrcode_img_content, { width: 280, margin: 2 }), controller: new AbortController(), pin: '' };
  session = login;
  void (async () => {
    const deadline = Date.now() + 300000;
    let origin = 'https://ilinkai.weixin.qq.com';
    try {
      while (login.active && Date.now() < deadline) {
        if (login.status.includes('need_verifycode') && !login.pin) { await delay(500, undefined, { signal: login.controller.signal }); continue; }
        const pin = login.pin; login.pin = '';
        let result;
        try { result = await wx.pollLogin(qr.qrcode, pin, origin, login.controller.signal); }
        catch (error) { if (login.controller.signal.aborted) break; await delay(1000, undefined, { signal: login.controller.signal }); continue; }
        login.status = result.status || 'wait';
        if (result.status === 'scaned_but_redirect') { origin = trustedOrigin('https://' + result.redirect_host); }
        if (result.status === 'confirmed') {
          if (!result.bot_token || !result.ilink_bot_id || !result.ilink_user_id) throw new Error('微信授权响应缺少必要信息');
          const next = { token: result.bot_token, bot: result.ilink_bot_id, owner: result.ilink_user_id, baseurl: trustedOrigin(result.baseurl || 'https://ilinkai.weixin.qq.com') };
          polling?.abort();
          if (account?.owner !== next.owner || account?.bot !== next.bot) { state = { accountKey: accountKey(next), cursor: '', inbox: [], outbox: [], memoryJobs: [], seen: [], history: state.history, thread: null }; await persist(); }
          await save('account', next); account = next; client = createClient(account); login.active = false; login.image = null; connect(); return;
        }
        if (['expired', 'verify_code_blocked', 'binded_redirect'].includes(result.status)) break;
        await delay(500, undefined, { signal: login.controller.signal });
      }
      login.active = false; login.image = null;
      if (login.status === 'wait' || login.status === 'scaned') login.status = 'expired';
    } catch (error) { login.active = false; login.image = null; login.status = 'failed'; lastError = safeError(error); }
  })();
}
function publicStatus(includeRecords = true) {
  return { connected, bound: Boolean(account), account: account ? { userId: account.owner, botId: account.bot } : null, lastError, login: session ? { active: session.active, status: session.status, image: session.image } : null,
    bindingKey: accountKey(account), version: '0.14.0', foregroundBusy: busy(true) || mutating, currentWorkspace: current?.settings.workspace || conversationWorkspace(), busy: busy(true) || mutating || Boolean(memoryWorker.active), permissions: permissionsStatus(), memoryLearning: memoryWorker.publicStatus(), diagnostics: { ...diagnostics }, outgoingMessages: (state.outgoingMessages || []).filter(item => item.accountKey === accountKey(account)).slice(-30), activeThread: state.thread, settings, current: current ? { title: current.job.text.slice(0, 80), startedAt: current.job.startedAt, approval: Boolean(current.approvals?.busy), question:Boolean(current.questions?.busy) } : null,
    collection: state.collection ? { messages: state.collection.messages.length, attachments: state.collection.messages.reduce((sum, source) => sum + source.media.length, 0) } : null,
    outboxPending: state.outbox.filter(entry => ['pending','sending'].includes(entry.status)).length, ...(includeRecords ? {tasks: ownedState().inbox.slice(-30).reverse().map(({ taskId, parentTaskId, supplementStatus, supplementReceipt, text, status, stage, receipt, delivery, result, memoryUsed, memoryError, createdAt, startedAt, finishedAt, deliveredAt, attachments, outputs }) => ({ attachments: (attachments || []).map(({kind, name}) => ({kind, name})), outputs: (outputs || []).map(({kind, name, delivery}) => ({kind, name, delivery})), taskId, parentTaskId, supplementStatus, supplementReceipt, stage, memoryUsed, memoryError, title: (text || '微信媒体任务').slice(0, 120), status, receipt, delivery, result, createdAt, startedAt, finishedAt, deliveredAt })), history: ownedState().history } : {}) };
}
function taskTitle(job) {
  if (job.text?.trim()) return job.text.trim().slice(0,120);
  const voice = job.attachments?.find(item => item.kind === 'voice' && item.transcript)?.transcript;
  if (voice) return ('语音 · '+voice).slice(0,120);
  const labels = {image:'图片',voice:'语音',video:'视频',file:'文件'};
  const names = (job.attachments || []).map(item => item.name || labels[item.kind]).filter(Boolean);
  const kind = labels[job.attachments?.[0]?.kind] || ({2:'图片',3:'语音',4:'文件',5:'视频'})[job.media?.[0]?.type];
  return ((kind ? kind+'任务' : '微信媒体任务') + (names.length ? ' · '+names.join('、') : '')).slice(0,120);
}
function taskNeedsAttention(job) {
  return questionNeedsAttention(job) || approvalNeedsAttention(job) || job.status === 'failed' || ['approval','question'].includes(job.stage) || ['unknown','partial','failed'].includes(job.delivery) || ['unknown','rejected'].includes(job.supplementStatus) || (job.receipt === 'unknown' && job.delivery !== 'sent');
}
function taskIsActive(job) { return ['pending','running'].includes(job.status) || (job.status === 'supplement' && ['pending','preparing','sending'].includes(job.supplementStatus)); }
function taskList(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('任务筛选格式无效');
  const { query = '', filter = 'all', page = 1 } = body;
  if (typeof query !== 'string' || query.length > 120 || !['all','active','attention','finished'].includes(filter) || !Number.isSafeInteger(page) || page < 1 || page > 1000) throw new Error('任务筛选或页码无效');
  const tasks = ownedState().inbox.slice().reverse();
  const term = query.trim().toLocaleLowerCase();
  const matches = tasks.filter(job => `${job.taskId} ${taskTitle(job)}`.toLocaleLowerCase().includes(term) && (filter === 'all' || (filter === 'active' ? taskIsActive(job) : filter === 'attention' ? taskNeedsAttention(job) : !taskIsActive(job))));
  const pages = Math.max(1, Math.ceil(matches.length / 20)); const selectedPage = Math.min(page, pages);
  return { connected, current: current ? {taskId:current.job.taskId,title:taskTitle(current.job)} : null, total:tasks.length, matched:matches.length, page:selectedPage, pages,
    counts:{all:tasks.length,active:tasks.filter(taskIsActive).length,attention:tasks.filter(taskNeedsAttention).length,finished:tasks.filter(job => !taskIsActive(job)).length},
    tasks:matches.slice((selectedPage-1)*20,selectedPage*20).map(job => ({taskId:job.taskId,title:taskTitle(job),state:taskState(job),active:taskIsActive(job),attention:taskNeedsAttention(job),createdAt:job.createdAt,startedAt:job.startedAt,finishedAt:job.finishedAt,delivery:job.delivery,progressStamp:job.progress ? job.progress.status+':'+job.progress.updatedAt : '',questionStamp:(job.questions||[]).map(q=>q.code+':'+q.status+':'+q.answered).join('|'),approvalStamp:(job.approvals||[]).map(item=>item.status+':'+(item.finishedAt||item.expiresAt||item.createdAt)).join('|')})) };
}
async function taskDetail(id) {
  if (typeof id !== 'string' || !/^T[A-F0-9]{8,64}$/i.test(id)) throw new Error('任务编号无效');
  const ownerKey = accountKey(account);
  const task = findTask(state, ownerKey, id);
  if (!task) throw new Error('未找到该任务，或记录已过期');
  const outputs = await Promise.all((task.outputs || []).map(async output => ({name:output.name || output.kind,delivery:output.delivery,availability:await attachmentState(output)})));
  if (ownerKey !== accountKey(account)) throw new Error('绑定账号已切换，请刷新任务记录');
  return { taskId:task.taskId,title:taskTitle(task),state:taskState(task),summary:taskSummary(task)+(task.stickerError?'\n表情提示：'+task.stickerError:''),result:task.result || '',parentTaskId:task.parentTaskId,memoryIds:(task.memoryUsed || []).map(entry=>entry.id),
    questions:(task.questions||[]).map(q=>({...q,label:questionLabels[q.status]||q.status})), progress: task.progress ? { ...task.progress } : null, outputs, approvals: (task.approvals || []).map(item => ({ ...item, label: approvalLabels[item.status] || '审批状态未知' })) };
}
async function action(name, body) {
  if (name === 'status') return publicStatus();
  if (name === 'settingsStatus') return publicStatus(false);
  if (name === 'tasks') return taskList(body);
  if (name === 'task') return taskDetail(body.id);
  if (name === 'history') return listHistory(ownedState(), current?.threadId);
  if (name === 'models') return {models:await modelCatalog(await ensureApp())};
  if (name === 'memoryList' || name === 'memoryExport') {
    const document = await memory.read(accountKey(account));
    if (name === 'memoryExport') return { text: exportMemory(document, body.format), format: body.format || 'json' };
    return { entries: document.entries.filter(entry => entry.scope === 'global' || entry.scope === currentScope()), used: document.entries.length, capacity: settings.memoryCapacity, always: document.entries.filter(entry => entry.mode === 'always').length, scope: currentScope(), suggestions: document.suggestions.filter(item => item.expiresAt > Date.now() && (item.operation.scope === 'global' || item.operation.scope === currentScope())), changes: document.changes.map(({id,entryId,createdAt}) => ({id,entryId,createdAt})) };
  }
  if (name === 'memoryChange') {
    if (!/^[0-9a-f-]{36}$/i.test(body.requestId || '')) throw new Error('记忆操作缺少请求编号');
    if (!['add','update','delete','restore','accept','dismiss','undo'].includes(body.action)) throw new Error('记忆操作无效');
    if (body.scope === 'workspace' && body.expectedWorkspace !== currentScope()) throw new Error('工作区已切换，请刷新记忆列表后重试');
    await memoryWorker.cancel();
    body = { ...body, contextScope: currentScope() };
    if (body.scope === 'workspace') body = { ...body, scope: currentScope() };
    return memory.change(accountKey(account), 'ui:' + body.requestId, { ...body, ...(body.action === 'add' ? { source: '插件设置' } : {}) });
  }
  if (['stickerList','stickerUpload','stickerChange'].includes(name)) {
    const key = accountKey(account);
    if (!key) throw new Error('请先绑定本人微信');
    if (name === 'stickerList') return { bindingKey: key, limit: 50, entries: (await stickers.read(key)).entries };
    if (body.bindingKey !== key) throw new Error('绑定账号已切换，请刷新表情库后重试');
    if (name === 'stickerUpload') await stickers.upload(key, body);
    else await stickers.change(key, body);
    return { bindingKey: key, limit: 50, entries: (await stickers.read(key)).entries };
  }
  if (name === 'login') { await login(); return publicStatus(); }
  if (name === 'pin') { if (!session?.active || !session.status.includes('need_verifycode') || !/^\d{4,12}$/.test(body.pin)) throw new Error('请输入手机显示的数字验证码'); session.pin = body.pin; return { ok: true }; }
  if (name === 'cancelLogin') { session?.controller.abort(); if (session) { session.active = false; session.image = null; session.status = 'cancelled'; } return { ok: true }; }
  if (name === 'switchWorkspace') {
    if(body.startNew!==undefined && typeof body.startNew!=='boolean')throw new Error('新会话选项无效');
    const next=await validateSettings({...settings,workspace:body.workspace});
    return switchWorkspaceSelection(next,{startNew:body.startNew===true});
  }
  if (name === 'save') {
    const next = await validateSettings({ ...settings, ...body });
    const otherChanges = Object.keys(defaults).some(key => !['sandbox', 'approvalsReviewer'].includes(key) && JSON.stringify(settings[key]) !== JSON.stringify(next[key]));
    if (busy(true) && otherChanges) throw new Error('任务执行中只能保存权限供下轮生效，其他设置请等待任务结束后保存');
    if (otherChanges) await memoryWorker.cancel();
    if (next.workspace !== settings.workspace && state.collection?.messages.length) throw new Error('请先用 /analyze 提交暂存材料，或 /discard 清空，再更换工作目录');
    if (settings.workspace !== next.workspace) return switchWorkspaceSelection(next);
    if (next.memoryDirectory !== settings.memoryDirectory) await memory.migrate(next.memoryDirectory);
    await save('settings', next);
    memory.directory = next.memoryDirectory; memory.capacity = next.memoryCapacity;
    settings = next; permissionError = ''; await applyPermissionsIfIdle(); memoryWorker.kick(); return publicStatus();
  }
  if (name === 'stop') return { message: await interrupt() };
  if (name === 'reconnect') { connected = false; lastError = ''; connect(); return publicStatus(); }
  if (name === 'logout') {
    await memoryWorker.cancel();
    if (busy(true)) throw new Error('请先等待任务结束再断开微信');
    if (state.collection?.messages.length) throw new Error('请先用 /analyze 提交暂存材料，或 /discard 清空，再断开微信');
    session?.controller.abort(); if (session) { session.active = false; session.image = null; }
    polling?.abort(); connected = false;
    await rm(home + '/account.json', { force: true }); account = null;
    state.outbox = []; state.memoryJobs = []; state.accountKey = null; delete state.memoryConfirmation; delete state.collection;
    state.cursor = ''; state.thread = null; state.inbox = []; state.seen = []; delete state.replyContext; delete state.sessionChoices; delete state.chatChoices;delete state.workspaceSessions;delete state.activeWorkspace;await persist();
    const previous = app; app = null; loadedThread = null; appliedPermissions = null; permissionError = ''; await previous?.close(); return publicStatus();
  }
  throw new Error('不支持的操作');
}
const key = await controlKey();
const authorization = key ? Buffer.from('Bearer ' + key) : null;
const server = createServer(async (request, response) => {
  try {
    if (authorization) {
      const provided = Buffer.from(request.headers.authorization || '');
      if (provided.length !== authorization.length || !timingSafeEqual(provided, authorization)) { response.writeHead(401); return response.end(); }
    }
    if (request.method !== 'POST') { response.writeHead(405); return response.end(); }
    const chunks = []; let size = 0;
    for await (const chunk of request) { size += chunk.length; if (size > (['/memoryChange','/stickerUpload'].includes(request.url) ? 8 * 1024 * 1024 : 16000)) throw new Error('请求过大'); chunks.push(chunk); }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    const name = request.url.slice(1);
    let result;
    if (['status','settingsStatus','tasks','task','history','models'].includes(name) || name === 'stop' || name === 'pin') result = await action(name, body);
    else result = await mutate(() => action(name, body));
    response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(result));
  } catch (error) { response.writeHead(400, { 'Content-Type': 'application/json' }); response.end(JSON.stringify({ error: /^[\p{Script=Han}]/u.test(error.message) ? error.message : '操作失败' })); }
});
// A second daemon must never remove or replace the active process's socket.
const lock = await open(home + '/daemon.lock', 'wx', 0o600).catch(async error => {
  if (error.code !== 'EEXIST') throw error;
  const pid = Number(await (await import('node:fs/promises')).readFile(home + '/daemon.lock', 'utf8'));
  try { process.kill(pid, 0); } catch (probe) { if (probe.code === 'ESRCH') { await rm(home + '/daemon.lock'); return open(home + '/daemon.lock', 'wx', 0o600); } throw probe; }
  throw new Error('微信后台已在运行');
});
await lock.writeFile(String(process.pid));
if (Object.hasOwn(storedSettings, 'voiceDelivery')) {
  const { voiceDelivery, ...remaining } = storedSettings;
  await save('settings', remaining);
}
if(state.thread){const entry=ownedState().history.find(h=>h.id===state.thread);if(entry){state.activeWorkspace=entry.workspace||settings.workspace;try{selectWorkspaceSession(state,await workspaceIdentity(state.activeWorkspace),state.thread);}catch{lastError='当前工作区关联未更新，请检查目录和本机状态。';log(lastError);}}}
await persist();
if (!isWindows) await rm(socket, { force: true });
server.listen(socket, async () => { if (!isWindows) await chmod(socket, 0o600); log('微信后台已就绪'); connect(); void applyPermissionsIfIdle(); });
async function shutdown() {
  if (closing) return; closing = true;
  await memoryWorker.cancel();
  await current?.approvals?.close('stopped');
  typing.stop(current);
  polling?.abort(); session?.controller.abort(); current?.controller.abort(); delivery.abort(); complete('interrupted'); await persist().catch(() => {}); disposeAudio(); await app?.close();
  await typing.queue;
  server.close(); await writing.catch(() => {}); if (!isWindows) await rm(socket, { force: true }); await lock.close(); await rm(home + '/daemon.lock', { force: true }); process.exit(0);
}
process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
