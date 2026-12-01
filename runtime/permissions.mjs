import { resolve, relative, isAbsolute } from 'node:path';

export const reviewerLabels = { user: '由我确认', auto_review: 'Codex 自动审查' };
export const sandboxLabels = { 'read-only': '只读', 'workspace-write': '工作目录内可写', 'danger-full-access': '完全访问' };
const policyTypes = { 'read-only': 'readOnly', 'workspace-write': 'workspaceWrite', 'danger-full-access': 'dangerFullAccess' };

export function permissionSelection(settings) {
  return { sandbox: settings.sandbox, approvalsReviewer: settings.approvalsReviewer || 'user' };
}

export function samePermissions(left, right) {
  return Boolean(left && right && left.sandbox === right.sandbox && (left.sandbox === 'danger-full-access' || left.approvalsReviewer === right.approvalsReviewer));
}

export function permissionPolicy(settings) {
  const selected = permissionSelection(settings);
  const unrestricted = selected.sandbox === 'danger-full-access';
  return {
    approvalPolicy: unrestricted ? 'never' : 'on-request',
    approvalsReviewer: selected.approvalsReviewer,
    sandboxPolicy: unrestricted ? { type: 'dangerFullAccess' } : selected.sandbox === 'read-only'
      ? { type: 'readOnly', networkAccess: false }
      : { type: 'workspaceWrite', writableRoots: [settings.workspace], networkAccess: false },
  };
}

export function threadPermissions(settings) {
  const { sandboxPolicy, ...policy } = permissionPolicy(settings);
  return {
    sandbox: settings.sandbox, ...policy,
    // Project defaults must not broaden the file/network choice shown in the plugin.
    config: { 'sandbox_workspace_write.network_access': false, 'sandbox_workspace_write.writable_roots': [] },
  };
}

export function verifiedPermissions(response, settings, threadId) {
  const desired = permissionPolicy(settings);
  const actual = response.sandboxPolicy || response.sandbox;
  const reviewer = response.approvalsReviewer === 'guardian_subagent' ? 'auto_review' : response.approvalsReviewer;
  const unrestricted = settings.sandbox === 'danger-full-access';
  if (!actual || actual.type !== policyTypes[settings.sandbox] || response.approvalPolicy !== desired.approvalPolicy || (!unrestricted && reviewer !== desired.approvalsReviewer)) {
    throw Object.assign(new Error('Codex 未确认所选权限和审批方式，尚未提交任务。请升级 Codex，或检查组织权限策略后重新应用。'), { permissionFailure: true });
  }
  if (!unrestricted && actual.networkAccess) {
    throw Object.assign(new Error('Codex 实际网络权限与插件选择不一致，尚未提交任务。请检查 Codex 权限策略。'), { permissionFailure: true });
  }
  const pathKey = path => process.platform === 'win32' ? resolve(path).toLocaleLowerCase() : resolve(path);
  if (response.cwd && pathKey(response.cwd) !== pathKey(settings.workspace)) {
    throw Object.assign(new Error('Codex 实际工作目录与当前会话不一致，尚未提交任务。'), { permissionFailure: true });
  }
  if (settings.sandbox === 'workspace-write' && (actual.writableRoots || []).some(root => {
    const name = relative(pathKey(settings.workspace), pathKey(root));
    return isAbsolute(name) || name === '..' || name.startsWith('../') || name.startsWith('..\\');
  })) throw Object.assign(new Error('Codex 实际可写范围超出当前工作目录，尚未提交任务。请检查权限策略。'), { permissionFailure: true });
  return { ...permissionSelection(settings), threadId, workspace: settings.workspace, approvalPolicy: response.approvalPolicy, networkAccess: unrestricted, verifiedAt: Date.now() };
}

export function permissionSummary(value) {
  return sandboxLabels[value.sandbox] + ' · ' + (value.sandbox === 'danger-full-access' ? '无需沙箱审批' : reviewerLabels[value.approvalsReviewer]);
}

export async function configureThreadPermissions(codex, settings, threadId, loaded = false) {
  const matches = response => { try { verifiedPermissions(response, settings, response.thread.id); return true; } catch { return false; } };
  if (threadId && loaded) {
    const response = await codex.updateThreadSettings(threadId, { cwd: settings.workspace, model: settings.model, ...permissionPolicy(settings) }, matches);
    return { response, actual: verifiedPermissions(response, settings, threadId) };
  }
  let response = await codex.request(threadId ? 'thread/resume' : 'thread/start', {
    ...(threadId ? { threadId, excludeTurns: true } : { serviceName: 'codex-weixin' }),
    cwd: settings.workspace, model: settings.model, ...threadPermissions(settings),
  });
  const id = response.thread.id;
  let actual;
  try { actual = verifiedPermissions(response, settings, id); }
  catch (error) {
    if (!error.permissionFailure) throw error;
    // A loaded thread can retain its settings when resumed. Update through the
    // settings API, then read the live thread back; no model turn is submitted.
    try {
      response = await codex.updateThreadSettings(id, { cwd: settings.workspace, model: settings.model, ...permissionPolicy(settings) }, matches);
    } catch (updateError) {
      if (updateError.writerBusy) throw updateError;
      throw Object.assign(new Error('Codex 未确认权限更新，尚未提交任务。请升级 Codex，或检查组织权限策略后重新应用。'), { permissionFailure: true });
    }
    actual = verifiedPermissions(response, settings, id);
  }
  return { response, actual };
}
