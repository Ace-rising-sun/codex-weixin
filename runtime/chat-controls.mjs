import { isAbsolute } from 'node:path';
import { realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { listHistory } from './history.mjs';

// Anchored, standalone phrases only. Quoted examples, negations, attachments
// and model output never become control instructions.
export function naturalControl(text) {
  if(typeof text!=='string' || text.length>500 || /[\n\r`“”「」]/u.test(text))return null;
  const value=text.trim().replace(/^(?:请帮我|帮我|请)/u,'').replace(/[。！!]$/u,'');
  const exact={'换个模型':'/model','换模型':'/model','切换模型':'/model','查看模型':'/model','模型列表':'/model','查看推理强度':'/effort','切换工作区':'/dir','换个工作区':'/dir','查看工作区':'/dir','工作区列表':'/dir','查看会话':'/list','会话列表':'/list','新开会话':'/new','开始新会话':'/new','查看当前会话':'/preview','查看状态':'/status','停止当前任务':'/stop'};
  if(exact[value])return exact[value];
  for(const [pattern,prefix] of [
    [/^(?:切换模型(?:为|到)?|使用模型|用模型)\s+(.+)$/u,'/model '],
    [/^把推理强度(?:调到|改为|设为)\s*(\w+)$/u,'/effort '],
    [/^(?:切换工作区(?:到)?|切换工作目录(?:到)?)\s+(.+)$/u,'/dir '],
    [/^切到\s*(.+?)\s*项目$/u,'/dir '],
    [/^切换到\s*(.+?)\s*会话$/u,'/resume-query '],
    [/^(?:搜索|查找)会话\s*[:：]?\s*(.+)$/u,'/search '],
    [/^找(?:一下)?(?:上次)?(?:讨论)?\s*(.+?)\s*的会话$/u,'/search '],
    [/^把当前会话(?:改名为|重命名为)\s*(.+)$/u,'/rename '],
    [/^回答\s+(\d{6}\s+.+)$/u,'/answer '],
  ]){const match=value.match(pattern);if(match)return prefix+match[1].trim();}
  return null;
}

export async function modelCatalog(codex) {
  const models=[],seen=new Set();let cursor;
  for(let page=0;page<10;page++){
    const response=await codex.request('model/list',{limit:100,...(cursor?{cursor}:{})});
    if(!Array.isArray(response.data))throw new Error('Codex 未返回模型列表');
    for(const item of response.data){
      if(item.hidden || typeof item.model!=='string' || !/^[\w][\w.:/-]{0,127}$/u.test(item.model) || seen.has(item.model))continue;
      seen.add(item.model);
      const efforts=(item.supportedReasoningEfforts||[]).map(e=>e.reasoningEffort).filter(e=>typeof e==='string' && /^[a-z][a-z0-9_-]{0,29}$/u.test(e));
      models.push({model:item.model,name:String(item.displayName||item.model).replace(/[\r\n]/gu,' ').slice(0,100),efforts:[...new Set(efforts)],defaultEffort:item.defaultReasoningEffort});
    }
    if(!response.nextCursor)return models;
    if(response.nextCursor===cursor)throw new Error('Codex 模型列表分页未推进');
    cursor=response.nextCursor;
  }
  throw new Error('Codex 模型列表过大，请稍后再试');
}

export function conversationPreview(state,id) {
  const entry=state.history.find(x=>x.id===id);if(!entry)return '未找到该会话。';
  const last=state.inbox.findLast(x=>x.threadId===id && !x.localOperation && x.operation!=='compact');
  const clip=text=>String(text||'').replace(/\s+/gu,' ').slice(0,160);
  return [entry.title,'工作目录 '+entry.workspace,last?.text?'最近问题：'+clip(last.text):'',last?.result?'最近回复：'+clip(last.result):''].filter(Boolean).join('\n');
}

export class ChatControls {
  constructor(context){Object.assign(this,context);}
  stamp(){return createHash('sha256').update(JSON.stringify([this.key(),this.settings()])).digest('hex');}
  remember(kind,items){this.state().chatChoices={kind,items,stamp:this.stamp(),expiresAt:Date.now()+600000};}
  choice(kind,index){const menu=this.state().chatChoices;return menu?.kind===kind && menu.stamp===this.stamp() && menu.expiresAt>Date.now()?menu.items[Number(index)-1]:undefined;}
  async catalog(){try{return await modelCatalog(await this.codex());}catch{throw new Error('暂时无法读取 Codex 模型列表，配置未修改；请检查 Codex 登录后重试。');}}
  async handle(text,job) {
    try { return await this.execute(text,job); }
    catch(error) { if (/^[\p{Script=Han}]/u.test(error.message)) error.controlFailure=true; throw error; }
  }
  async execute(text,job) {
    if(/^[MWC]\d+$/u.test(text)){
      const kind={M:'model',W:'dir',C:'use'}[text[0]];
      const item=this.choice(kind,text.slice(1));
      if(!item)return '选择已过期或配置已变化，请重新打开对应列表。';
      return this.run('/'+kind+' '+item,job);
    }
    const match=text.match(/^\/(model|effort|reasoning|dir|search|preview|rename|resume-query)(?:\s+([\s\S]*))?$/u);
    if(!match)return null;
    const kind=match[1],arg=(match[2]||'').trim(),settings=this.settings();
    if(kind==='model' || kind==='effort' || kind==='reasoning'){
      const models=await this.catalog();
      if(kind==='model'){
        if(!arg){this.remember('model',models.map(m=>m.model));return `当前模型：${settings.model}\n`+models.map((m,i)=>`M${i+1}. ${m.name} · ${m.model}`).join('\n')+'\n回复 M编号，或 /model 模型ID。仅修改微信助手的独立模型。';}
        const id=/^\d+$/u.test(arg)?this.choice('model',arg):arg;
        const model=models.find(m=>m.model===id);
        if(!model)return '模型不在当前可用列表中，或编号已过期；请发送 /model 重新选择。';
        const effort=model.efforts.includes(settings.effort)?settings.effort:model.defaultEffort;
        if(typeof effort!=='string' || !model.efforts.includes(effort))return '该模型未提供可用推理强度，设置未修改。';
        await this.save({model:model.model,effort});delete this.state().chatChoices;
        return `已切换模型：${model.model}\n推理强度：${effort}\n保留当前会话，下一轮生效。`;
      }
      const model=models.find(m=>m.model===settings.model);
      if(!model)return '当前独立模型未在可用列表中，先发送 /model 选择模型。';
      if(!arg)return `当前推理强度：${settings.effort}\n可用：${model.efforts.join('、')}\n发送 /effort 强度，或“把推理强度调到 high”。`;
      if(!model.efforts.includes(arg))return '该模型不支持此强度，可用：'+model.efforts.join('、');
      await this.save({effort:arg});delete this.state().chatChoices;return '已设置推理强度：'+arg+'，下一轮生效。';
    }
    if(kind==='dir'){
      const paths=[...new Set([settings.workspace,...(settings.workspaces||[]),...this.owned().history.map(x=>x.workspace)].filter(Boolean))];
      if(!arg){this.remember('dir',paths);return `当前工作目录：${this.workspace()}\n`+paths.map((p,i)=>`W${i+1}. ${p}`).join('\n')+'\n回复 W编号恢复该工作区上次会话；无历史时新建。/dir 目录 --new 可明确新建。新目录请在插件设置登记。';}
      const startNew=/(?:^|\s)--new$/u.test(arg);
      const selection=startNew?arg.replace(/(?:^|\s)--new$/u,'').trim()||this.workspace():arg;
      const selector=/^\d+$/u.test(selection)?this.choice('dir',selection):selection;
      const matches=paths.filter(p=>p===selector || (!isAbsolute(selector||'') && p.replace(/\\/gu,'/').split('/').at(-1)===selector));
      if(matches.length!==1)return matches.length?'目录名称不唯一，请发送 /dir 后按 W编号选择。':'目录未登记或编号已过期，请在插件设置添加工作区后重试。';
      const workspace=await realpath(matches[0]).catch(()=>null);
      if(!workspace)return '该工作目录已不存在，请在插件设置更新。';
      const saved=await this.save({workspace,startNew});delete this.state().chatChoices;
      const thread=saved.activeThread?saved.history.find(h=>h.id===saved.activeThread):null;
      return `已切换工作目录：${workspace}\n${thread?'已恢复会话：'+thread.title+'；后续消息继续原上下文。':'下一条任务使用新会话；原会话和助手记忆保留。'}`;
    }
    const owned=this.owned();
    if(kind==='search' || kind==='resume-query'){
      if(!arg || arg.length>120)return '发送 /search 关键词 搜索会话。';
      const terms=arg.toLocaleLowerCase().split(/\s+/u), history=listHistory(owned).history;
      const matches=history.filter(h=>{const content=[h.title,h.preview,h.workspace,...owned.inbox.filter(j=>j.threadId===h.id).map(j=>(j.text||'')+' '+(j.result||'').slice(0,2000))].join(' ').toLocaleLowerCase();return terms.every(t=>content.includes(t));});
      if(kind==='resume-query' && matches.length===1)return this.run('/use '+matches[0].id,job);
      this.remember('use',matches.slice(0,10).map(m=>m.id));
      return matches.length?`找到 ${matches.length} 个会话（显示前 10 个）：\n`+matches.slice(0,10).map((m,i)=>`C${i+1}. ${m.title}\n${m.preview||m.workspace}`).join('\n\n')+'\n回复 C编号 切换；/preview 会话ID 预览。':'没有找到匹配的会话。';
    }
    const resolve=selector=>{
      if(!selector)return owned.history.find(h=>h.id===this.state().thread);
      const exact=owned.history.find(h=>h.id===selector);if(exact)return exact;
      const id=/^\d+$/u.test(selector)?this.state().sessionChoices?.[Number(selector)-1]:null;
      const matches=owned.history.filter(h=>id?h.id===id:(selector.length>=6 && h.id.startsWith(selector)));
      return matches.length===1?matches[0]:null;
    };
    if(kind==='preview'){const target=resolve(arg);return target?conversationPreview(owned,target.id):'没有找到唯一的会话，请先发送 /list。';}
    if(kind==='rename'){
      const parts=arg.match(/^(\d+|[a-f0-9-]{6,36})\s+(.+)$/iu),target=resolve(parts?.[1]),title=parts?parts[2]:arg;
      if(!target)return '没有找到要改名的会话，请先发送 /list。';
      if(!title || [...title].length>80 || /[\r\n\x00-\x1f]/u.test(title))return '会话名称应为 1 到 80 字符。用法：/rename 新名称，或 /rename 序号 新名称。';
      this.state().history.find(h=>h.id===target.id).title=title;
      return '已修改插件会话名称：'+title+'。';
    }
    return null;
  }
}
