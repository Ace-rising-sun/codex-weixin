export function isQuotaCommand(text) {
  return text === '/quota' || /^(?:(?:看|查)(?:一)?下|查询)?\s*(?:我(?:的)?|当前)?\s*codex\s*(?:周|7\s*天|剩余)?额度\s*(?:还剩多少|还有多少|是多少)?[？?。！!\s]*$/iu.test(text);
}

export function formatQuota(result, now = Date.now()) {
  const snapshot = result?.rateLimitsByLimitId?.codex || result?.rateLimits;
  if (!snapshot) throw new Error('Codex 未返回可用额度，本次没有获取实时数据。');
  const date = timestamp => new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(timestamp);
  const lines = [];
  for (const [key, fallback] of [['primary', '主要额度'], ['secondary', '次要额度']]) {
    const window = snapshot[key];
    if (!window || !Number.isFinite(window.usedPercent) || window.usedPercent < 0) continue;
    const minutes = window.windowDurationMins;
    const label = minutes === 10080 ? '7 天额度' : minutes && minutes % 1440 === 0 ? minutes / 1440 + ' 天额度' : minutes && minutes % 60 === 0 ? minutes / 60 + ' 小时额度' : fallback;
    lines.push(`${label}剩余 ${Math.max(0, 100 - window.usedPercent)}%` + (Number.isSafeInteger(window.resetsAt) && window.resetsAt > 0 ? `，${date(window.resetsAt * 1000)} 重置` : ''));
  }
  if (!lines.length) throw new Error('Codex 未返回额度百分比，本次无法确认剩余额度。');
  const balance = snapshot.credits?.balance;
  if (typeof balance === 'string' && /^\d+(?:\.\d+)?$/u.test(balance)) lines.push('账户积分：' + balance);
  return lines.join('\n') + '\n查询时间：' + date(now) + '（北京时间，实时查询）';
}
