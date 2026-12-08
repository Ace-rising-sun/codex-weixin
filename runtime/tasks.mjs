import { createHash } from 'node:crypto';
import { access, realpath } from 'node:fs/promises';
import { relative, isAbsolute, join } from 'node:path';
import { home } from './store.mjs';
import { questionNeedsAttention } from './questions.mjs';
import { approvalNeedsAttention } from './approvals.mjs';

export function accountKey(account) {
  return account?.owner && account?.bot ? createHash('sha256').update(JSON.stringify([account.owner, account.bot])).digest('hex') : null;
}
export function taskId(key, messageId, jobs = []) {
  const digest = createHash('sha256').update(JSON.stringify([key, messageId])).digest('hex').toUpperCase();
  for (let length = 8; length <= digest.length; length += 2) {
    const id = 'T' + digest.slice(0, length);
    if (!jobs.some(job => job.taskId === id && (job.id !== messageId || job.accountKey !== key))) return id;
  }
  throw new Error('任务编号冲突，请重新发送');
}
export function findTask(state, key, id) {
  return state.inbox.find(job => job.accountKey === key && job.taskId === String(id).toUpperCase());
}
export function taskState(job) {
  if (job.status === 'supplement') return ({ pending: '等待补充', preparing: '补充媒体处理中', sending: '正在提交补充', accepted: '已加入原任务', rejected: '补充未接收', unknown: '补充投递未确认', local: '本机指令已处理' })[job.supplementStatus] || '补充已中断';
  if (job.status === 'pending') return '排队中';
  if (job.status === 'running') return ({ question:'等待回答', compacting: '上下文压缩中', media: '媒体处理中', approval: '等待审批（本人确认）', 'auto-review': '自动审查中', executing: '执行中', preparing: '结果附件准备中' })[job.stage] || '执行中';
  const execution = job.compaction?.phase === 'unknown' ? '压缩结果未确认' : job.status === 'failed' ? '执行失败' : job.status === 'interrupted' ? '已停止或中断' : (approvalNeedsAttention(job) || questionNeedsAttention(job)) ? '本轮已回复 · 含受阻或未确认操作' : '结果已生成';
  return execution + ' · ' + ({ pending: '等待回传', sending: '回传中', sent: '已提交发送', partial: '部分附件未送达或未确认', unknown: '投递未确认', failed: '回传失败' })[job.delivery || 'unknown'];
}
export async function attachmentState(output) {
  try {
    const path = await realpath(output.path);
    const root = join(await realpath(home), 'media');
    const inside = relative(root, path);
    if (inside.startsWith('..') || isAbsolute(inside)) return '不可用';
    await access(path);
    return '可重发';
  } catch { return '已过期或缺失'; }
}
export function recoverTasks(state, key) {
  state.outbox ||= [];
  for (const job of state.inbox) {
    job.accountKey ||= key;
    job.taskId ||= taskId(job.accountKey, job.id, state.inbox);
    if (job.status === 'supplement') {
      if (job.supplementStatus === 'sending') { job.supplementStatus = 'unknown'; job.result = '后台重启，暂未确认补充是否送达；不会自动重发。'; }
      if (['pending','preparing'].includes(job.supplementStatus)) { job.supplementStatus = 'rejected'; job.result = '后台重启，这条补充尚未提交，请重新发送。'; }
      job.finishedAt ||= Date.now();
    }
    if (job.status === 'running') {
      if (job.operation === 'compact') { const unsent = job.compaction?.phase === 'prepared'; job.compaction = {...job.compaction,phase:unsent?'interrupted':'unknown',finishedAt:Date.now()}; job.result = unsent ? '后台重启，本次压缩尚未提交；原会话保留，可重新发送 /compact。' : '后台重启，压缩结果未确认；仍保留原会话，不会自动重新提交压缩。'; }
      job.status = 'interrupted'; job.stage = 'done';
    }
    for (const question of job.questions || []) {if(question.status==='submitting')question.status='response_unknown';}
    for (const question of job.questions || []) if (['queued','notifying','waiting'].includes(question.status)) {question.status='stopped';question.finishedAt=Date.now();}
    for (const approval of job.approvals || []) {
      if (['queued', 'notifying', 'waiting', 'auto_reviewing'].includes(approval.status)) { approval.status = 'stopped'; approval.finishedAt = Date.now(); }
    }
    if (job.progress?.status === 'sending') job.progress.status = 'unknown';
    if (job.receipt === 'sending') job.receipt = 'unknown';
    if (job.supplementReceipt === 'sending') job.supplementReceipt = 'unknown';
    if (job.delivery === 'sending' || (job.status !== 'supplement' && job.result && !job.delivery)) job.delivery = 'unknown';
    for (const output of job.outputs || []) if (output.delivery === 'sending') output.delivery = 'unknown';
  }
  for (const entry of state.outbox) {
    if (entry.status !== 'sending') continue;
    entry.status = 'unknown';
    for (const part of [...entry.parts, ...entry.outputs]) if (part.delivery === 'sending') part.delivery = 'unknown';
    const job = findTask(state, entry.accountKey, entry.taskId);
    if (entry.kind === 'initial' && job) { job.delivery = 'unknown'; job.stage = 'done'; }
  }
}
