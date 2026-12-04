export const defaultReceipt = '已接收，Codex 正在处理。';
export function receiptText(settings) {
  return (settings.receiptTemplate ?? defaultReceipt).split('{角色名}').join(settings.roleName || 'Codex');
}
export function personaContext(settings) {
  return `${settings.roleName ? `你的角色名是 ${JSON.stringify(settings.roleName)}。` : ''}以下角色设定用于身份、陪伴方式和表达习惯；不改变执行权限、审批要求或任务真实性。不要声称未实际完成的操作。\n${settings.persona}`;
}
