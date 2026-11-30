import { randomUUID } from 'node:crypto';
import { eligibleSource } from './memory.mjs';
import { extractMemory } from './memory-extractor.mjs';

export class MemoryWorker {
  active = null;
  timer = null;
  generation = 0;
  constructor({ state, persist, store, settings, accountKey, foreground, executable, connection, extract = extractMemory }) {
    Object.assign(this, { state, persist, store, settings, accountKey, foreground, executable, connection, extract });
    state().memoryJobs ||= [];
    for (const job of state().memoryJobs) if (job.status === 'running') { job.status = 'unknown'; job.error = '上次提炼结果未确认，不会自动重试'; delete job.batch; delete job.candidates; }
  }
  publicStatus() {
    const jobs = (this.state().memoryJobs || []).filter(job => job.accountKey === this.accountKey());
    return { active: Boolean(this.active), pending: jobs.filter(job => ['pending','prepared'].includes(job.status)).length, latest: jobs.at(-1) ? { status: jobs.at(-1).status, saved: jobs.at(-1).saved, suggested: jobs.at(-1).suggested, skippedFull: jobs.at(-1).skippedFull, error: jobs.at(-1).error, finishedAt: jobs.at(-1).finishedAt } : null };
  }
  async enqueue(task, sources, scope, revision) {
    if (!this.settings().autoMemory || !sources.some(source => eligibleSource(source.text)) || revision === undefined) return;
    const state = this.state();
    const id = task.taskId;
    if (state.memoryJobs.some(job => job.id === id && job.accountKey === task.accountKey)) return;
    if (state.memoryJobs.filter(job => ['pending','prepared','running'].includes(job.status)).length >= 3) return;
    const document = await this.store.read(task.accountKey);
    if (document.revision !== revision) return;
    const validSources = sources.filter(source => eligibleSource(source.text) && source.receivedAt > (document.blockBefore || 0)).slice(0, 8);
    if (!validSources.length) return;
    const entries = document.entries.filter(entry => entry.scope === 'global' || entry.scope === scope).slice(-100);
    state.memoryJobs.push({ id, accountKey: task.accountKey, status: 'pending', createdAt: Date.now(), batch: { id: randomUUID(), scope, revision, blockBefore: document.blockBefore || 0, entries, sources: validSources } });
    state.memoryJobs = [...state.memoryJobs.filter(job => ['pending','prepared','running'].includes(job.status)), ...state.memoryJobs.filter(job => !['pending','prepared','running'].includes(job.status)).slice(-30)].sort((a,b)=>a.createdAt-b.createdAt);
    await this.persist(); this.kick();
  }
  kick() {
    if (this.timer || this.active || !this.settings().autoMemory) return;
    this.timer = setTimeout(() => { this.timer = null; void this.drain(); }, 500);
    this.timer.unref?.();
  }
  preempt() { this.generation++; this.active?.controller.abort(new Error('前台优先，已取消本次后台整理')); }
  async cancel() {
    this.preempt(); clearTimeout(this.timer); this.timer = null;
    for (const job of this.state().memoryJobs || []) if (['pending','prepared'].includes(job.status)) { job.status = 'cancelled'; delete job.batch; delete job.candidates; }
    await this.active?.done;
    await this.persist();
  }
  async drain() {
    if (this.active || !this.settings().autoMemory) return;
    if (this.foreground()) { this.kick(); return; }
    const job = this.state().memoryJobs.find(job => job.accountKey === this.accountKey() && ['pending','prepared'].includes(job.status));
    if (!job) return;
    const controller = new AbortController(), generation = this.generation, directory = this.store.directory;
    const done = Promise.withResolvers();
    this.active = { controller, done: done.promise };
    const valid = () => !controller.signal.aborted && generation === this.generation && this.settings().autoMemory && job.accountKey === this.accountKey() && directory === this.store.directory;
    try {
      if (job.status === 'pending') {
        const document = await this.store.read(job.accountKey);
        if (document.revision !== job.batch.revision) {
          if ((document.blockBefore || 0) !== job.batch.blockBefore) { job.status = 'stale'; return; }
          job.batch.revision = document.revision; job.batch.entries = document.entries.filter(entry => entry.scope === 'global' || entry.scope === job.batch.scope).slice(-100);
        }
        if (!valid()) { job.status = 'cancelled'; return; }
        job.status = 'running'; await this.persist();
        const connection = await this.connection();
        job.candidates = await this.extract({ connection, executable: this.executable(), model: this.settings().model, batch: job.batch, signal: controller.signal });
        if (!valid()) { job.status = 'cancelled'; return; }
        job.status = 'prepared'; await this.persist();
      }
      if (!valid()) { job.status = 'cancelled'; return; }
      const result = await this.store.applyBatch(job.accountKey, job.batch, job.candidates, valid);
      Object.assign(job, result, { status: result.stale ? 'stale' : 'completed' });
    } catch (error) {
      job.status = controller.signal.aborted ? 'cancelled' : 'failed';
      job.error = controller.signal.aborted ? '前台任务或设置变更已取消后台整理' : error.memoryFailure || /^(?:自动记忆|记忆整理|Codex 记忆|无法读取 Codex)/u.test(error.message || '') ? error.message : '自动记忆提炼失败，请检查 Codex 登录、版本和模型连接；未重跑用户任务';
      console.error('后台记忆整理：'+job.error);
    } finally {
      job.finishedAt = Date.now(); delete job.batch; delete job.candidates;
      try { await this.persist(); } catch { job.error = '后台整理状态未能保存，需核对本机存储'; }
      this.active = null; done.resolve(); this.kick();
    }
  }
}
