import { randomInt } from 'node:crypto';
import { redactApproval } from './approvals.mjs';

export const questionLabels = { queued:'等待前一组问题', notifying:'正在发送问题', waiting:'等待回答', submitting:'回答正在提交', answered:'回答已提交', expired:'回答已过期', delivery_unknown:'问题投递未确认', response_unknown:'回答提交未确认', stopped:'任务停止', finished:'本轮结束', withdrawn:'Codex 已撤回', unsupported:'问题格式不支持' };
export const questionNeedsAttention = job => (job.questions || []).some(q => ['expired','delivery_unknown','response_unknown','unsupported'].includes(q.status));

function validateQuestions(value) {
  if (!Array.isArray(value) || !value.length || value.length > 8) return false;
  const ids = new Set();
  return value.every(q => {
    if (!q || typeof q.id !== 'string' || !q.id || q.id.length > 160 || ids.has(q.id) || typeof q.question !== 'string' || !q.question.trim() || q.question.length > 1600 || q.isSecret) return false;
    ids.add(q.id);
    return q.options == null || (Array.isArray(q.options) && q.options.length <= 12 && new Set(q.options.map(o=>o?.label)).size === q.options.length && q.options.every(o=>typeof o?.label==='string' && o.label.trim() && o.label.length<=200 && typeof o.description==='string' && o.description.length<=500));
  });
}

// One native request may contain several questions. Keep partial answers in
// memory and submit the native response once, only after every question is answered.
export class QuestionQueue {
  queue = [];
  active = null;
  closed = false;
  writing = Promise.resolve();
  usedCodes = new Set();
  constructor({job,codex,deliver,persist,changed,failed,timeoutMs=300000}) {
    Object.assign(this,{job,codex,deliver,persist,changed,failed,timeoutMs});
    job.questions ||= [];
  }
  get busy() { return Boolean(this.active || this.queue.length); }
  serial(fn) { const work=this.writing.then(fn);this.writing=work.catch(this.failed);return work; }
  enqueue({id,params}) {
    return this.serial(async()=>{
      if (this.closed) { this.codex.respond(id,{answers:{}}); return; }
      const code=this.newCode();
      if([this.active,...this.queue].some(p=>p?.id===id))return;
      const record={code,status:'queued',createdAt:Date.now(),total:params.questions?.length||0,answered:0};
      this.job.questions.push(record);
      if (!validateQuestions(params.questions)) {
        record.status='unsupported';record.finishedAt=Date.now();await this.persist();
        this.codex.respond(id,{answers:{}});
        void this.deliver('Codex 的问题包含敏感输入或当前不支持的格式，尚未代答。请改用普通文字提问。',{timeout:8000}).catch(()=>{});
        return;
      }
      this.queue.push({id,code,record,questions:params.questions,index:0,answers:Object.create(null)});
      this.changed();await this.persist();await this.advance();
    });
  }
  newCode(){let code;do{code=String(randomInt(100000,1000000));}while(this.usedCodes.has(code));this.usedCodes.add(code);return code;}
  async advance() {
    if(this.closed || this.active || !this.queue.length)return;
    this.active=this.queue.shift();await this.show(this.active);
  }
  async show(p) {
    const q=p.questions[p.index];if(p.index){p.code=this.newCode();p.record.code=p.code;}p.record.status='notifying';p.record.question=redactApproval(q.question,1000);
    p.record.expiresAt=Date.now()+this.timeoutMs;
    clearTimeout(p.timer);p.timer=setTimeout(()=>void this.serial(()=>this.finish(p,'expired')).catch(()=>{}),this.timeoutMs);
    this.changed();await this.persist();
    const options=(q.options||[]).map((o,i)=>`${i+1}. ${redactApproval(o.label,200)}${o.description?'：'+redactApproval(o.description,300):''}`);
    const text=`请回答 · ${p.index+1}/${p.questions.length}\n${p.record.question}\n${options.join('\n')}\n\n`+
      (options.length?'可直接回复选项编号或完整选项；':'')+`${!options.length||q.isOther?'自定义回答':'指定答案'}用 /answer ${p.code} 内容。\n放弃本组问题：/answer ${p.code} cancel；5 分钟有效。`;
    const index=p.index;
    void this.deliver(text,{timeout:8000}).then(()=>this.serial(async()=>{
      if(this.active!==p || p.index!==index)return;
      p.record.status='waiting';await this.persist();
    }),()=>this.serial(async()=>{
      if(this.active===p && p.index===index)await this.finish(p,'delivery_unknown');
    })).catch(this.failed);
  }
  matches(text) {
    const q=this.active?.questions[this.active.index];
    return Boolean(q && q.options?.length && (/^\d+(?:\s*[,，、]\s*\d+)*$/u.test(text) || q.options?.some(o=>o.label===text)));
  }
  answer(code,text) {
    return this.serial(async()=>{
      const p=this.active;
      if(!p || (code && code!==p.code) || p.record.expiresAt<Date.now())return '回答编号无效或已过期。';
      if(text==='cancel'){await this.finish(p,'withdrawn');return '已放弃本组问题，未代选答案。';}
      const q=p.questions[p.index],options=q.options||[];
      if(!text.trim() || text.length>2000)return '回答应为 1 到 2000 字符。';
      let answers;
      if(options.length && /^\d+(?:\s*[,，、]\s*\d+)*$/u.test(text)) {
        const indexes=text.split(/[,，、]/u).map(x=>Number(x.trim())-1);
        if(indexes.some(i=>!options[i]))return '选项编号无效，请按当前问题的编号回答。';
        answers=[...new Set(indexes)].map(i=>options[i].label);
      } else if(options.some(o=>o.label===text))answers=[text];
      else if(!options.length || q.isOther)answers=[text];
      else return '这道题需要选择已有选项，请回复编号或完整选项。';
      p.answers[q.id]={answers};p.index++;p.record.answered=p.index;
      if(p.index<p.questions.length){await this.show(p);return '已记录，继续回答下一题。';}
      await this.finish(p,'answered');
      return p.record.status==='response_unknown'?'回答提交未确认，不会自动重发。':'回答已提交，继续处理。';
    });
  }
  async finish(p,status,respond=true) {
    if(this.active!==p && !this.queue.includes(p))return;
    clearTimeout(p.timer);
    if(this.active===p)this.active=null;else this.queue.splice(this.queue.indexOf(p),1);
    p.record.status=status==='answered'?'submitting':status;p.record.finishedAt=Date.now();this.changed();
    // Persist submission intent before writing to the native pipe. An uncertain
    // write must never cause replay of an answer after a restart.
    await this.persist();
    try { if(respond)this.codex.respond(p.id,{answers:status==='answered'?p.answers:{}});p.record.status=status;await this.persist(); }
    catch {p.record.status='response_unknown';await this.persist();}
    await this.advance();
  }
  resolved(id) {return this.serial(async()=>{const p=[this.active,...this.queue].find(x=>x?.id===id);if(p)await this.finish(p,'withdrawn',false);});}
  close(status='finished') {this.closed=true;return this.serial(async()=>{for(const p of [this.active,...this.queue].filter(Boolean))await this.finish(p,status);});}
}
