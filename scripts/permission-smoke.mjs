import assert from 'node:assert/strict';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Codex } from '../runtime/codex.mjs';
import { configureThreadPermissions } from '../runtime/permissions.mjs';

// The caller must supply its isolated CODEX_HOME. No authentication or model
// turn is needed: a synthetic history item makes the local thread resumable.
export async function verifyCodexPermissions(executable, directory) {
  await mkdir(directory, { recursive: true });
  const app = new Codex({ executable, directory, onEvent() {}, onExit() {} });
  try {
    await app.ready;
    let threadId;
    for (const [sandbox, approvalsReviewer] of [['workspace-write','user'], ['workspace-write','auto_review'], ['workspace-write','auto_review'], ['read-only','auto_review'], ['danger-full-access','auto_review'], ['read-only','user']]) {
      const { response, actual } = await configureThreadPermissions(app, { workspace: directory, model: 'gpt-6.2-sol', sandbox, approvalsReviewer }, threadId, Boolean(threadId));
      assert.equal(actual.sandbox, sandbox);
      assert.equal(actual.approvalsReviewer, approvalsReviewer);
      if (!threadId) await app.request('thread/inject_items', { threadId: response.thread.id, items: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Synthetic local permission configuration check. No model turn requested.' }] }] });
      threadId = response.thread.id;
    }
    // Injecting history queues disk I/O. Observe its actual file before using a
    // fresh connection; the RPC acknowledgement alone is not a flush barrier.
    async function historyFile(folder) {
      for (const entry of await readdir(folder, { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error; })) {
        const file = join(folder, entry.name);
        if (entry.isDirectory()) { const found = await historyFile(file); if (found) return found; }
        else if (entry.name.includes(threadId) && (await readFile(file)).length) return file;
      }
    }
    let persisted;
    for (let attempt = 0; attempt < 100 && !persisted; attempt++) { persisted = await historyFile(join(process.env.CODEX_HOME, 'sessions')); if (!persisted) await delay(50); }
    assert.ok(persisted, '合成会话历史尚未落盘');
    await app.close();
    const resumed = new Codex({ executable, directory, onEvent() {}, onExit() {} });
    try { await resumed.ready; const result = await configureThreadPermissions(resumed, { workspace: directory, model: 'gpt-6.2-sol', sandbox:'workspace-write', approvalsReviewer:'auto_review' }, threadId); assert.equal(result.actual.approvalsReviewer,'auto_review'); }
    finally { await resumed.close(); }
    console.log('真实 Codex 权限升降、审批者切换、旧会话恢复和实际值回读通过；未提交模型任务。');
  } finally { await app.close(); }
}
