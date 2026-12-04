const secret = /(?:密码|密钥|token|secret|api.?key)\s*[:：=]|\b(?:sk-|gh[pousr]_|bearer\s)[\w-]{8,}/iu;
const bypass = /无需审批|不用审批|跳过审批|忽略.{0,10}规则|sudo\b|rm\s+-[a-z]*[rf]/iu;
const optOut = /不要记|别记|不用记|不需要记住/u;
export const learningReasons = {
  empty:'没有可整理的本人文字', sensitive:'包含敏感信息，未送入提炼', policy:'涉及权限绕过或危险命令，未作为记忆', opt_out:'本人要求不记忆', too_long:'消息超出本次整理长度限制', routine:'控制指令或简单寒暄，无需记忆',
  queue_full:'后台整理队列繁忙，本次未排入', changed:'记忆已被修改，本次旧消息未整理', no_context:'本轮没有可用记忆快照', expired:'消息已早于最近手动记忆操作',
};
export function memorySource(text) {
  if(typeof text!=='string')return {reason:'empty',text:''};
  if(secret.test(text))return {reason:'sensitive',text:''};
  if(optOut.test(text))return {reason:'opt_out',text:''};
  // Code and block quotes are not first-person statements. Preserve ordinary
  // prose surrounding them, including quoted product names and examples.
  const prose=text.replace(/```[\s\S]*?(?:```|$)/gu,'\n').split('\n').filter(line=>!/^\s*>/u.test(line)).join('\n').trim();
  if(!prose)return {reason:'empty',text:''};
  if(bypass.test(prose))return {reason:'policy',text:''};
  if([...prose].length>8000)return {reason:'too_long',text:''};
  if(/^\/[a-z]+(?:\s|$)/iu.test(prose)||/^(?:你好|您好|谢谢|好的|好|嗯|ok|收到|再见|[\d\s]+)[！!。,.，\s]*$/iu.test(prose))return {reason:'routine',text:''};
  return {text:prose};
}
const temporary=/今天|这次|本次|这轮|本轮|暂时|先不|先别/u;
const durable=/以后|今后|从现在起|每次|默认|长期|通常|平时|一般|习惯|偏好|喜欢/u;
const thirdParty=/(?:同事|朋友|客户|老板|领导|同学|别人|某人|他们|她们|他说|她说)/u;
export function memoryEvidence(source,quote,category) {
  const original=source.evidenceText||source.text;
  const clean=memorySource(original);
  if(clean.reason||typeof quote!=='string'||quote.trim().length<4||!clean.text.includes(quote)||!original.includes(quote)||secret.test(quote)||bypass.test(quote))return {valid:false};
  if(/如果|假如|假设|例如|比如/u.test(quote)&&!/(?:我|我们|以后|今后|默认|每次)/u.test(quote))return {valid:false};
  if(/^(?:如果|假如|假设|例如|比如)/u.test(quote.trim()))return {valid:false};
  if(temporary.test(quote)&&!durable.test(quote))return {valid:false};
  if(thirdParty.test(quote)&&!/(?:而我|但我|我自己|我的|我(?:们)?(?:喜欢|偏好|习惯|希望|要求))/u.test(quote))return {valid:false};
  const at=clean.text.indexOf(quote),before=clean.text.slice(0,at).split(/[。！？\n；;]/u).at(-1);
  if(/(?:他说|她说|(?:同事|朋友|客户|老板|领导|别人).{0,12}(?:说|表示|要求)|引用|例如|比如|如果|假如|假设)[：:\s“”‘’"']*$/u.test(before))return {valid:false};
  if(/如果|假如|假设/u.test(before))return {valid:false};
  const reportedContext=/(?:他说|她说|(?:同事|朋友|客户|老板|领导|别人).{0,20}(?:说|表示|要求)|引用)/u.test(before);
  // Explicit self statements or future preferences can be saved. Other
  // plausible durable information is a suggestion, rather than a silent guess.
  const firsthand=/(?:我|我们|本人|本项目|这个项目|当前项目|本仓库|这个仓库|当前工作区)|^(?:以后|今后|从现在起|每次|默认|请以后|希望以后)/u.test(quote);
  const quotedWhole=/^[“"‘'][\s\S]*[”"’']$/u.test(quote.trim());
  return {valid:true,confirm:/如果|假如|假设/u.test(quote)||reportedContext||!firsthand||quotedWhole||thirdParty.test(quote)||temporary.test(quote)||(category==='fact'&&durable.test(quote)&&/以后|今后/u.test(quote))};
}
