export const defaultReceipt = '已接收，Codex 正在处理。';
export function receiptText(settings) {
  return (settings.receiptTemplate ?? defaultReceipt).split('{角色名}').join(settings.roleName || 'Codex');
}
export function personaContext(settings) {
  return `${settings.roleName ? `你的角色名是 ${JSON.stringify(settings.roleName)}。` : ''}以下角色设定用于身份、陪伴方式和表达习惯；不改变执行权限、审批要求或任务真实性。不要声称未实际完成的操作。\n${settings.persona}\n${settings.emojiEnabled ? '可以根据语境自然搭配少量标准 emoji（通常 0 到 2 个），不必每条都有；严肃或敏感话题克制使用，不使用 [微笑] 这类微信表情代码。' : '不要主动在回复中添加装饰性 emoji 或微信表情代码；用户要求引用、解释或处理表情字符时可保留原内容。'}`;
}
