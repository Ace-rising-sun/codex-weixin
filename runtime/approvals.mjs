import { randomInt } from 'node:crypto';

export const approvalMethods = new Set(['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/permissions/requestApproval']);
export const approvalLabels = { queued: '等待前一项审批', notifying: '正在提交审批提示', waiting: '等待本人确认', approved: '本人已批准', rejected: '本人已拒绝', expired: '等待确认已过期', delivery_unknown: '审批提示投递未确认', response_unknown: '审批决定提交未确认', stopped: '任务停止，审批已取消', finished: '本轮结束，审批已取消', withdrawn: 'Codex 已撤回审批', auto_reviewing: '自动审查中', auto_approved: '自动审查已通过', auto_denied: '自动审查未通过', auto_timed_out: '自动审查超时', auto_aborted: '自动审查已取消' };
const attention = new Set(['rejected', 'expired', 'delivery_unknown', 'response_unknown', 'auto_denied', 'auto_timed_out']);
export const approvalNeedsAttention = job => (job.approvals || []).some(item => attention.has(item.status));

export function redactApproval(value, limit = 240) {
  return String(value || '').replace(/\b(?:sk-[\w-]{16,}|gh[pousr]_[\w]{16,}|xox\w-[\w-]{16,})\b/gu, '（已隐藏）')
    .replace(/((?:api[ _-]?key|secret|token|password|密码|密钥)\s*[:=：]\s*|\bbearer\s+)["']?[^\s"',;]+/giu, '$1（已隐藏）')
    .replace(/(https?:\/\/[^\s?#]+)[?#][^\s]*/giu, '$1（参数已隐藏）')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/gu, '').slice(0, limit);
}

export function approvalDescription(method, params) {
  const network = params.networkApprovalContext;
  const purpose = redactApproval(params.reason, 180).replace(/\s+/gu, ' ').trim();
  const title = network ? '访问网络服务' : method === 'item/fileChange/requestApproval' ? '修改受保护的文件' : method === 'item/permissions/requestApproval' ? '申请额外文件或网络权限' : '执行一条本机命令';
  const permissions = method === 'item/permissions/requestApproval' ? params.permissions : null;
  const scope = permissions ? requestedPermissionText(permissions) : network ? redactApproval(network.host, 120) : redactApproval(params.grantRoot || params.cwd, 180);
  const scopeLabel = permissions ? '申请权限' : network ? '网络目标' : params.grantRoot ? '申请写入位置' : '执行目录';
  return { summary: purpose || title, type: title, scope, scopeLabel, command: redactApproval(params.command, 2400) };
}

function requestedPermissionText(permissions) {
  const parts = [];
  if (permissions.network?.enabled) parts.push('联网访问');
  const files = permissions.fileSystem;
  for (const [key, label] of [['read', '读取'], ['write', '写入']]) {
    for (const path of files?.[key] || []) parts.push(label + '：' + path);
  }
  for (const entry of files?.entries || []) {
    const path = entry.path;
    const names = { root: '系统根目录', minimal: '基础系统目录', project_roots: '项目目录', tmpdir: '临时目录', slash_tmp: '系统临时目录', unknown: '额外路径' };
    const target = path.type === 'path' ? path.path : path.type === 'glob_pattern' ? path.pattern : (names[path.value?.kind] || '额外路径') + (path.value?.subpath ? '/' + path.value.subpath : '');
    parts.push(({ read: '读取', write: '写入', deny: '限制访问' })[entry.access] + '：' + target);
  }
  return redactApproval(parts.join('；') || '额外访问权限，详情请在任务记录核对', 2400);
}

function decision(method, permissions, accept) {
  return method === 'item/permissions/requestApproval' ? { permissions: accept ? permissions || {} : {}, scope: 'turn' } : { decision: accept ? 'accept' : 'decline' };
}

export class ApprovalQueue {
  #queue = [];
  #active = null;
  #writing = Promise.resolve();
  #closed = false;

  constructor({ job, codex, deliver, persist, changed, failed, timeoutMs = 120000 }) {
    Object.assign(this, { job, codex, deliver, persist, changed, failed, timeoutMs });
    job.approvals ||= [];
  }

  get active() { return this.#active; }
  get busy() { return Boolean(this.#active || this.#queue.length); }
  #serial(action) {
    const pending = this.#writing.then(action);
    this.#writing = pending.catch(error => { this.failed(error); });
    return pending;
  }

  enqueue({ id, method, params }) {
    return this.#serial(async () => {
      if (this.#closed) { this.codex.respond(id, decision(method, params.permissions, false)); return; }
      let code;
      do { code = String(randomInt(100000, 1000000)); } while (this.job.approvals.some(item => item.code === code));
      const record = { code, ...approvalDescription(method, params), lifetime: method === 'item/permissions/requestApproval' ? 'turn' : 'request', status: 'queued', createdAt: Date.now() };
      const pending = { id, method, permissions: params.permissions, record, code };
      this.job.approvals.push(record); this.#queue.push(pending);
      // Admission already blocks the task, even while its first durable write
      // is pending. Status queries and typing must observe that same boundary.
      this.changed(this.busy);
      await this.persist();
      await this.#advance();
    });
  }

  async #advance() {
    if (this.#closed || this.#active || !this.#queue.length) return;
    const pending = this.#queue.shift(); this.#active = pending;
    pending.record.status = 'notifying'; this.changed(this.busy); await this.persist();
    const title = redactApproval(this.job.text || '微信媒体任务', 70).replace(/\s+/gu, ' ');
    const scope = pending.record.scope.length > 260 ? pending.record.scope.slice(0, 260) + '…（更多范围见任务记录）' : pending.record.scope;
    const detail = [pending.record.summary, scope ? pending.record.scopeLabel + '：' + scope : '', pending.record.lifetime === 'turn' ? '授权期限：仅本轮任务。' : '授权期限：仅本次操作。', '任务：' + title, '命令与权限详情可在插件「任务记录」查看。'].filter(Boolean).join('\n');
    // Network I/O stays outside the decision lane: an early reply must not wait
    // behind the HTTP acknowledgement for its own approval prompt.
    void this.deliver(`任务等待批准\n${detail}\n\n回复 /approve ${pending.code} 或 /reject ${pending.code}，两分钟内有效。`, { timeout: 8000 }).then(
      () => this.#serial(async () => {
        if (this.#closed || this.#active !== pending) return;
        pending.record.status = 'waiting'; pending.record.expiresAt = Date.now() + this.timeoutMs;
        pending.timer = setTimeout(() => { void this.#serial(() => this.#finish(pending, 'expired')).catch(() => {}); }, this.timeoutMs);
        await this.persist();
      }),
      () => this.#serial(() => this.#finish(pending, 'delivery_unknown')),
    ).catch(error => this.failed(error));
  }

  async #finish(pending, status, respond = true) {
    if (this.#active !== pending && !this.#queue.includes(pending)) return false;
    clearTimeout(pending.timer);
    if (this.#active === pending) this.#active = null;
    else this.#queue.splice(this.#queue.indexOf(pending), 1);
    pending.record.status = status; pending.record.finishedAt = Date.now();
    try { if (respond) this.codex.respond(pending.id, decision(pending.method, pending.permissions, status === 'approved')); }
    catch { pending.record.status = 'response_unknown'; }
    this.changed(this.busy); await this.persist(); await this.#advance();
    return true;
  }

  respond(code, accept) {
    return this.#serial(async () => {
      const pending = this.#active;
      if (!pending || pending.code !== code) return '批准码无效或已过期。';
      await this.#finish(pending, accept ? 'approved' : 'rejected');
      return pending.record.status === 'response_unknown' ? '审批决定提交未确认，不会自动重发。请查看任务记录。' : accept ? '已批准本次请求。' : '已拒绝本次请求。';
    });
  }

  resolved(id) {
    return this.#serial(async () => {
      const pending = [this.#active, ...this.#queue].find(item => item?.id === id);
      if (pending) await this.#finish(pending, 'withdrawn', false);
    });
  }

  close(reason = 'finished') {
    this.#closed = true;
    return this.#serial(async () => {
      for (const pending of [this.#active, ...this.#queue].filter(Boolean)) await this.#finish(pending, reason);
    });
  }
}

export function recordAutoReview(job, params) {
  if (!params.reviewId || !params.review?.status) return;
  const statuses = { inProgress: 'auto_reviewing', approved: 'auto_approved', denied: 'auto_denied', timedOut: 'auto_timed_out', aborted: 'auto_aborted' };
  const status = statuses[params.review.status]; if (!status) return;
  job.approvals ||= [];
  let record = job.approvals.find(item => item.reviewId === params.reviewId);
  if (!record) { record = { reviewId: params.reviewId, type: 'Codex 自动审查', createdAt: params.startedAtMs || Date.now() }; job.approvals.push(record); }
  record.status = status; record.summary = redactApproval(params.review.rationale || approvalLabels[status], 240);
  if (status !== 'auto_reviewing') record.finishedAt = params.completedAtMs || Date.now();
}

export function approvalResultNote(job) {
  const blocked = (job.approvals || []).filter(item => attention.has(item.status));
  if (!blocked.length) return '';
  return '权限处理：' + [...new Set(blocked.map(item => approvalLabels[item.status]))].join('、') + '。相关操作未获批准或提交未确认；详情见任务记录。';
}
