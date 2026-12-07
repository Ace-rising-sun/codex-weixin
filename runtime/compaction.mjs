// A standalone owner message is required. Files, quotes and explanatory prose
// must not turn into state-changing control operations.
export function isCompactCommand(text) {
  const value = String(text).trim();
  return value === '/compact' || /^(?:请|帮我|请帮我)?(?:把)?(?:当前(?:这轮)?(?:的)?(?:会话|对话|上下文)压缩(?:一下)?|压缩(?:一下)?(?:当前(?:这轮)?(?:的)?)?(?:会话|对话|上下文)(?:一下)?)[。！!]?$/u.test(value);
}
