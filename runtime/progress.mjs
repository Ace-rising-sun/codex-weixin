import { redactApproval } from './approvals.mjs';

export function elapsedText(milliseconds) {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  if (!seconds) return '不足 1 秒';
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分 ${seconds % 60} 秒`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分 ${seconds % 60} 秒`;
}
export function resultWithDuration(text, job) {
  if (!job.threadId) return text;
  const wait = job.startedAt - job.createdAt;
  return `${text}\n\n⏱ 耗时：${elapsedText(job.finishedAt - job.startedAt)}${wait >= 1000 ? `（另排队 ${elapsedText(wait)}）` : ''}`;
}

// Only complete public commentary is eligible. Never forward code, media
// directives, tool output or reasoning, even if a model mislabels that content.
export function progressSummary(value, limit = 160) {
  const text = String(value || '');
  if (/```|WEIXIN_(?:MEDIA|VOICE):|\b(?:import |from .* import |subprocess\.|curl |python[23]? |\/bin\/(?:ba)?sh|powershell\b)/iu.test(text)) return '';
  return redactApproval(text, 4000)
    .replace(/https?:\/\/\S+/giu, '（链接）')
    .replace(/(?:[a-z]:[\\/]|\/(?:[a-zA-Z0-9._-]+\/)+)[^\s<>，。；]+/giu, '（本机文件）')
    .replace(/\s+/gu, ' ').trim().slice(0, limit);
}

// One serial lane for a channel's typing indicator. Cancellation is ordered
// before a replacement task's start; late completion cannot cancel its typing.
export class TypingIndicator {
  queue = Promise.resolve();
  pending = 0;
  serial(action) {
    this.pending++;
    this.queue = this.queue.then(action).catch(() => {}).finally(() => { this.pending--; });
    return this.queue;
  }
  start(owner, client, job, context) {
    if (this.active?.owner === owner) return;
    if (this.active) this.stop(this.active.owner);
    const lease = { owner, client, job, context, failed: false, refreshing: false };
    this.active = lease;
    const refresh = () => {
      if (lease.refreshing || lease.failed || this.active !== lease) return;
      lease.refreshing = true;
      void this.serial(async () => {
        try {
          if (this.active !== lease) return;
          lease.ticket ??= await client.typingTicket(job.sender, context());
          if (!lease.ticket || this.active !== lease) { lease.failed = true; return; }
          await client.setTyping(job.sender, lease.ticket, true);
        } catch { lease.failed = true; }
        finally { lease.refreshing = false; }
      });
    };
    lease.timer = setInterval(refresh, 5000); lease.timer.unref?.();
    refresh();
  }
  stop(owner) {
    const lease = this.active;
    if (lease?.owner !== owner) return;
    this.active = null; clearInterval(lease.timer);
    return this.serial(async () => {
      if (lease.ticket) await lease.client.setTyping(lease.job.sender, lease.ticket, false);
    });
  }
}

const toolStages = {
  commandExecution: '正在执行操作', fileChange: '正在修改文件', mcpToolCall: '正在调用工具',
  dynamicToolCall: '正在调用工具', webSearch: '正在查询资料', imageGeneration: '正在生成图片',
};
const stages = { media: '正在处理输入和附件', executing: '正在处理任务', preparing: '正在准备结果和附件' };

export class TaskProgress {
  closed = false;
  disabled = false;
  phase = '';
  lastPhase = '';
  lastSentAt = 0;
  sent = 0;
  constructor({ job, client, typing, context, receipt, persist, maySend, onError, now = Date.now, firstAfterMs = 20000, intervalMs = 45000, heartbeatMs = 120000 }) {
    Object.assign(this, { job, client, typing, context, receipt, persist, maySend, onError, now, firstAfterMs, intervalMs, heartbeatMs });
  }
  start() {
    this.typing.start(this, this.client, this.job, this.context);
    this.timer = setInterval(() => { void this.refresh(); }, 1000); this.timer.unref?.();
  }
  event(method, params) {
    if (this.closed) return;
    const item = params.item;
    if (method === 'item/completed' && item?.type === 'agentMessage' && item.phase === 'commentary') {
      const summary = progressSummary(item.text);
      if (summary) this.phase = summary;
    } else if (method === 'item/started' && toolStages[item?.type]) this.phase = toolStages[item.type];
    else if (method === 'item/completed' && toolStages[item?.type]) this.phase = '正在分析执行结果';
  }
  refresh() {
    if (this.closed || !this.maySend()) return this.close();
    const waiting = this.job.stage === 'approval' || this.job.stage === 'auto-review';
    if (waiting) { this.typing.stop(this); return this.inFlight; }
    this.typing.start(this, this.client, this.job, this.context);
    if (this.disabled || this.inFlight || this.now() - this.job.startedAt < this.firstAfterMs) return this.inFlight;
    const phase = this.job.stage === 'executing' ? this.phase || stages.executing : stages[this.job.stage];
    if (!phase) return;
    // Long jobs keep a low-frequency heartbeat. After several messages, stay
    // quiet except for a two-minute liveness update; do not flood a phone chat.
    const interval = this.sent >= 4 || phase === this.lastPhase ? this.heartbeatMs : this.intervalMs;
    if (this.sent && this.now() - this.lastSentAt < interval) return;
    const controller = new AbortController(); this.controller = controller;
    this.inFlight = this.send(phase, controller).finally(() => { this.inFlight = null; });
    return this.inFlight;
  }
  async send(phase, controller) {
    try {
      await this.receipt();
      if (this.closed || !this.maySend() || ['approval','auto-review'].includes(this.job.stage)) return;
      this.job.progress = { text: phase, status: 'sending', updatedAt: this.now() }; await this.persist();
      if (this.closed || !this.maySend()) { this.job.progress.status = 'cancelled'; await this.persist(); return; }
      const title = progressSummary(this.job.text || '微信媒体任务', 36) || '微信任务';
      await this.client.send(this.job.sender, this.context(), `处理中 · ${title}\n${phase}\n已处理 ${elapsedText(this.now() - this.job.startedAt)}`, { signal: controller.signal, timeout: 4000 });
      Object.assign(this.job.progress, { status: 'accepted', updatedAt: this.now() });
      this.lastPhase = phase; this.lastSentAt = this.now(); this.sent++;
      await this.persist();
    } catch (error) {
      this.disabled = true;
      if (this.job.progress?.status === 'sending') {
        this.job.progress.status = error.apiRejected ? 'rejected' : 'unknown';
        this.job.progress.updatedAt = this.now();
        await this.persist().catch(() => {});
      }
      if (!this.closed) this.onError('阶段进度未能确认回传，已停止本轮进度推送；任务与最终结果继续。');
    }
  }
  close() {
    this.closed = true; clearInterval(this.timer); this.controller?.abort();
    // Do not await typing or progress I/O in the execution worker. The result
    // delivery lane waits only for this task's bounded progress send to settle.
    this.typing.stop(this);
    return this.inFlight || Promise.resolve();
  }
}
