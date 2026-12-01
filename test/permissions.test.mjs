import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { permissionPolicy, threadPermissions, verifiedPermissions, samePermissions } from '../runtime/permissions.mjs';
import { ApprovalQueue, approvalNeedsAttention, recordAutoReview, approvalDescription } from '../runtime/approvals.mjs';
import { formatQuota, isQuotaCommand } from '../runtime/quota.mjs';

test('permission choices preserve sandbox boundaries and explicitly select the reviewer', () => {
  const settings = { workspace: join(tmpdir(), 'example-project'), sandbox: 'workspace-write', approvalsReviewer: 'auto_review' };
  assert.deepEqual(permissionPolicy(settings), { approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', sandboxPolicy: { type: 'workspaceWrite', writableRoots: [settings.workspace], networkAccess: false } });
  assert.equal(threadPermissions(settings).config['sandbox_workspace_write.network_access'], false);
  const response = { cwd: settings.workspace, sandbox: permissionPolicy(settings).sandboxPolicy, approvalPolicy: 'on-request', approvalsReviewer: 'auto_review' };
  assert.equal(verifiedPermissions(response, settings, 'thread').approvalsReviewer, 'auto_review');
  for (const change of [{ approvalsReviewer: 'user' }, { approvalPolicy: 'never' }, { sandbox: { type: 'workspaceWrite', networkAccess: true } }, { sandbox: { type: 'dangerFullAccess' } }]) {
    assert.throws(() => verifiedPermissions({ ...response, ...change }, settings, 'thread'), /未确认|不一致/);
  }
  assert.throws(() => verifiedPermissions({ thread: {} }, settings, 'thread'), /未确认/);
  assert.deepEqual(permissionPolicy({ ...settings, sandbox: 'read-only' }).sandboxPolicy, { type: 'readOnly', networkAccess: false });
  assert.equal(permissionPolicy({ ...settings, sandbox: 'danger-full-access' }).approvalPolicy, 'never');
  assert.equal(samePermissions({ sandbox: 'danger-full-access', approvalsReviewer: 'user' }, { sandbox: 'danger-full-access', approvalsReviewer: 'auto_review' }), true);
});

async function until(predicate) {
  for (let i = 0; i < 100; i++) { if (predicate()) return; await delay(5); }
  assert.fail('Approval did not reach the expected state');
}
function queue(t, extra = {}) {
  const job = { id: 'synthetic-message', text: '检查项目依赖', taskId: 'TSYNTHETIC' }, replies = [], prompts = [], snapshots = [];
  const approval = new ApprovalQueue({ job, codex: { respond: (id, result) => replies.push({ id, result }) }, deliver: async text => prompts.push(text), persist: async () => snapshots.push(structuredClone(job.approvals)), changed() {}, failed(error) { throw error; }, ...extra });
  t.after(() => approval.close());
  const request = (id, method = 'item/commandExecution/requestApproval') => approval.enqueue({ id, method, params: { reason: '读取依赖信息', cwd: '/example/project', command: 'example-tool --token=synthetic-secret', permissions: { network: { enabled: true } } } });
  return { approval, job, replies, prompts, snapshots, request };
}

test('approval admission updates task state before its first slow durable write', async t => {
  const held = Promise.withResolvers(); let writes = 0, phase = 'executing';
  const f = queue(t, { persist: async () => { if (++writes === 1) await held.promise; }, changed: busy => { phase = busy ? 'approval' : 'executing'; } });
  const pending = f.request(1);
  try {
    await until(() => f.approval.busy);
    assert.equal(phase, 'approval'); assert.equal(f.prompts.length, 0);
  } finally { held.resolve(); await pending; }
});

test('concurrent manual approvals are queued and each code answers only its own request', async t => {
  const f = queue(t);
  await Promise.all([f.request(1), f.request(2, 'item/permissions/requestApproval')]);
  await until(() => f.approval.active?.record.status === 'waiting');
  assert.equal(f.prompts.length, 1); assert.equal(f.replies.length, 0);
  assert.doesNotMatch(f.prompts[0], /example-tool|synthetic-secret/);
  assert.doesNotMatch(JSON.stringify(f.job.approvals), /synthetic-secret/);
  const first = f.approval.active.code;
  await f.approval.respond(first, true);
  await until(() => f.prompts.length === 2);
  assert.match(f.prompts[1], /授权期限：仅本轮任务/);
  assert.equal(f.replies[0].id, 1); assert.deepEqual(f.replies[0].result, { decision: 'accept' });
  assert.match(await f.approval.respond(first, true), /无效或已过期/);
  await f.approval.respond(f.approval.active.code, false);
  assert.deepEqual(f.replies[1], { id: 2, result: { permissions: {}, scope: 'turn' } });
  assert.deepEqual(f.job.approvals.map(item => item.status), ['approved', 'rejected']);
  assert.equal(approvalNeedsAttention(f.job), true);
});

test('the approval lifetime starts after prompt submission, and expiration is distinct from rejection', async t => {
  let submitted;
  const pendingDelivery = new Promise(resolve => { submitted = resolve; });
  const f = queue(t, { timeoutMs: 20, deliver: () => pendingDelivery });
  await f.request(1); await delay(35);
  assert.equal(f.job.approvals[0].status, 'notifying'); assert.equal(f.replies.length, 0);
  submitted(); await until(() => f.job.approvals[0].status === 'expired');
  assert.deepEqual(f.replies, [{ id: 1, result: { decision: 'decline' } }]);
  assert.ok(f.job.approvals[0].expiresAt >= f.job.approvals[0].createdAt + 20);
});

test('unknown prompt delivery is recorded, not retried, and an early reply beats a late acknowledgement', async t => {
  let deliveries = 0;
  const f = queue(t, { deliver: async () => { deliveries++; throw new Error('unknown'); } });
  await f.request(1); await until(() => f.job.approvals[0].status === 'delivery_unknown');
  assert.equal(deliveries, 1); assert.equal(f.replies.length, 1);
  let acknowledge;
  const second = queue(t, { deliver: () => new Promise(resolve => { acknowledge = resolve; }) });
  await second.request(2);
  const code = second.approval.active.code;
  await second.approval.respond(code, true); acknowledge(); await delay(5);
  assert.equal(second.job.approvals[0].status, 'approved'); assert.equal(second.replies.length, 1);
});

test('stop cancels active and queued requests once; response failures never resubmit approvals', async t => {
  const f = queue(t); await f.request(1); await f.request(2); await f.approval.close('stopped'); await f.approval.close('stopped');
  assert.equal(f.replies.length, 2); assert.deepEqual(f.job.approvals.map(item => item.status), ['stopped', 'stopped']);
  let attempts = 0;
  const second = queue(t, { codex: { respond() { attempts++; throw new Error('connection closed'); } } });
  await second.request(3); const code = second.approval.active.code;
  assert.match(await second.approval.respond(code, true), /未确认/);
  await second.approval.respond(code, true); assert.equal(attempts, 1);
  assert.equal(second.job.approvals[0].status, 'response_unknown');
});

test('server withdrawal clears stale confirmation codes without answering an already resolved request', async t => {
  const f = queue(t); await f.request(1); await f.request(2);
  const first = f.approval.active.code;
  await f.approval.resolved(1); await f.approval.resolved(1);
  assert.equal(f.replies.length, 0); assert.equal(f.job.approvals[0].status, 'withdrawn');
  assert.match(await f.approval.respond(first, true), /无效或已过期/);
  await f.approval.respond(f.approval.active.code, true);
  assert.deepEqual(f.replies, [{id:2,result:{decision:'accept'}}]);
});

test('automatic reviews preserve their actual outcomes and redact diagnostic text', () => {
  const job = {};
  recordAutoReview(job, { reviewId: 'synthetic-review', review: { status: 'inProgress' } });
  recordAutoReview(job, { reviewId: 'synthetic-review', review: { status: 'denied', rationale: 'token=synthetic-secret 操作超出授权' } });
  assert.equal(job.approvals.length, 1); assert.equal(job.approvals[0].status, 'auto_denied');
  assert.doesNotMatch(job.approvals[0].summary, /synthetic-secret/); assert.ok(approvalNeedsAttention(job));
  recordAutoReview(job, {reviewId:'no-rationale',review:{status:'approved'}});
  assert.equal(job.approvals[1].summary,'自动审查已通过');
});

test('permission prompts distinguish requested access from the command working directory', () => {
  const grant = approvalDescription('item/permissions/requestApproval', { cwd: '/example/project', permissions: { network: { enabled: true }, fileSystem: { write: ['/example/other'], entries: [{ access:'read',path:{type:'special',value:{kind:'root'}} }] } } });
  assert.equal(grant.scopeLabel, '申请权限'); assert.match(grant.scope, /联网访问/); assert.match(grant.scope, /写入：\/example\/other/); assert.match(grant.scope, /读取：系统根目录/);
  const command = approvalDescription('item/commandExecution/requestApproval', { cwd:'/example/project', command:'example' });
  assert.equal(command.scopeLabel, '执行目录');
});

test('quota aliases are unambiguous and results never invent missing percentages or disclose account ids', () => {
  for (const text of ['/quota', '看一下我的 codex 额度', '当前 codex 周额度还有多少', '查询Codex剩余额度']) assert.ok(isQuotaCommand(text), text);
  for (const text of ['解释 Codex 额度的计算方法', '帮我修改查额度的代码', '/quota publish']) assert.equal(isQuotaCommand(text), false, text);
  const result = formatQuota({ accountId: 'private-example-id', rateLimits: { secondary: { usedPercent: 25, windowDurationMins: 10080, resetsAt: 1900000000 } } }, 1800000000000);
  assert.match(result, /7 天额度剩余 75%/); assert.match(result, /查询时间：.*北京时间/); assert.doesNotMatch(result, /private-example-id/);
  assert.throws(() => formatQuota({ rateLimits: { primary: {} } }), /无法确认/);
  assert.throws(() => formatQuota({}), /没有获取实时数据/);
});
