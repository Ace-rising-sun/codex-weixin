import { randomUUID } from 'node:crypto';
import { memorySource, learningReasons } from './memory-source.mjs';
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
    const state=this.state(),key=this.accountKey();
    const jobs=(state.memoryJobs||[]).filter(job=>job.accountKey===key);
    const checks=(state.inbox||[]).filter(job=>job.accountKey===key&&job.memoryCheck).map(job=>job.memoryCheck);
    const latest=[...checks,...jobs].sort((a,b)=>(b.finishedAt||b.createdAt)-(a.finishedAt||a.createdAt))[0];
    const labels={pending:'等待空闲',running:'正在整理',prepared:'等待保存',cancelled:'前台任务或设置变更已取消本次整理',failed:'整理失败',unknown:'上次结果未确认，不会自动重试',stale:'记忆已变化，旧结果未保存'};
    const summary=!latest?'':latest.status==='completed'
      ? latest.saved||latest.suggested ? `已保存 ${latest.saved||0} 条，待确认 ${latest.suggested||0} 条`+(latest.skippedFull?`，容量不足跳过 ${latest.skippedFull} 条`:'')
        : latest.skippedFull ? '容量已满，本次未新增' : latest.duplicates ? '内容重复，没有重复保存' : '未发现需要长期保存的信息'
      : latest.status==='skipped'?learningReasons[latest.reason]||'本次未整理':labels[latest.status]||'待核对';
    return {active:Boolean(this.active),pending:jobs.filter(job=>['pending','prepared'].includes(job.status)).length,
      latest:latest?{status:latest.status,summary,saved:latest.saved,suggested:latest.suggested,duplicates:latest.duplicates,skippedFull:latest.skippedFull,error:latest.error,finishedAt:latest.finishedAt}:null};
  }
  async enqueue(task, sources, scope, revision) {
    if(!this.settings().autoMemory||!sources.length)return;
    const state=this.state(),id=task.taskId;
    if(state.memoryJobs.some(job=>job.id===id&&job.accountKey===task.accountKey))return;
    const skip=async reason=>{task.memoryCheck={status:'skipped',reason,finishedAt:Date.now()};await this.persist();};
    if(revision===undefined)return skip('no_context');
    const assessed=sources.map(source=>({source,check:memorySource(source.text)}));
    const allowed=assessed.filter(item=>!item.check.reason).map(({source,check})=>({...source,text:check.text,...(source.text!==check.text?{evidenceText:source.text}:{})}));
    if(!allowed.length)return skip(assessed[0]?.check.reason||'empty');
    if(state.memoryJobs.filter(job=>['pending','prepared','running'].includes(job.status)).length>=3)return skip('queue_full');
    const document=await this.store.read(task.accountKey);
    if(document.revision!==revision)return skip('changed');
    const validSources=allowed.filter(source=>source.receivedAt>(document.blockBefore||0)).slice(0,8);
    if(!validSources.length)return skip('expired');
    const entries=document.entries.filter(entry=>entry.scope==='global'||entry.scope===scope).slice(-100);
    state.memoryJobs.push({id,accountKey:task.accountKey,status:'pending',createdAt:Date.now(),batch:{id:randomUUID(),scope,revision,blockBefore:document.blockBefore||0,entries,sources:validSources}});
    state.memoryJobs=[...state.memoryJobs.filter(job=>['pending','prepared','running'].includes(job.status)),...state.memoryJobs.filter(job=>!['pending','prepared','running'].includes(job.status)).slice(-30)].sort((a,b)=>a.createdAt-b.createdAt);
    await this.persist();this.kick();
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
