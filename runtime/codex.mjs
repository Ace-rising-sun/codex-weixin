import packageInfo from '../package.json' with { type: 'json' };
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export class Codex {
  #child;
  #pending = new Map();
  #nextId = 1;
  #closed;
  #settingsWaiters = new Map();
  #threadSettings = new Map();

  constructor({ executable, directory, onEvent, onExit }) {
    const childEnv = { ...process.env };
    delete childEnv.WECOM_BOT_ID;
    delete childEnv.WECOM_BOT_SECRET;
    const args = ['app-server', '--listen', 'stdio://'];
    const script = executable.endsWith('.cjs');
    const child = spawn(script ? process.execPath : executable, script ? [executable, ...args] : args, {
      cwd: directory,
      env: childEnv,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    this.#child = child;
    this.#closed = new Promise(resolve => child.once('close', resolve));

    const fail = () => {
      if (!this.#child) return;
      this.#child = undefined;
      if (child.exitCode === null && !child.killed) child.kill();
      for (const { reject } of this.#pending.values()) reject(new Error('Codex App Server 已退出'));
      this.#pending.clear();
      for (const waiter of this.#settingsWaiters.values()) waiter.reject(new Error('Codex App Server 已退出'));
      this.#settingsWaiters.clear();
      this.#threadSettings.clear();
      onExit(this);
    };
    child.once('error', fail);
    child.once('exit', fail);
    child.stdin.on('error', fail);
    createInterface({ input: child.stdout }).on('line', line => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (message.method) {
        if (message.method === 'thread/settings/updated') {
          const settings = this.#rememberSettings(message.params?.threadId, message.params?.threadSettings);
          this.#settingsWaiters.get(message.params?.threadId)?.resolve(settings);
        }
        onEvent(message);
      } else {
        const request = this.#pending.get(message.id);
        if (!request) return;
        if (message.error) request.reject(Object.assign(new Error(`Codex 请求失败 (${message.error.code})`), { rpcCode: message.error.code, rpcMessage: message.error.message, writerBusy: /active writer/.test(message.error.message || '') }));
        else {
          if (['thread/start','thread/resume'].includes(request.method)) this.#rememberSettings(message.result?.thread?.id, message.result);
          if (request.method === 'thread/unsubscribe') this.#threadSettings.delete(request.threadId);
          request.resolve(message.result);
        }
      }
    });

    this.ready = this.request('initialize', {
      clientInfo: { name: 'codex_weixin', title: 'Codex Weixin', version: packageInfo.version },
      capabilities: { experimentalApi: true },
    }).then(() => this.#write({ method: 'initialized' }));
  }

  request(method, params, timeout = 15_000) {
    return new Promise((resolve, reject) => {
      const id = this.#nextId++;
      const settle = callback => value => {
        clearTimeout(timer);
        this.#pending.delete(id);
        callback(value);
      };
      const timer = timeout > 0
        ? setTimeout(() => this.#pending.get(id)?.reject(new Error(`Codex ${method} 超时`)), timeout)
        : undefined;
      this.#pending.set(id, { method, threadId: params?.threadId, resolve: settle(resolve), reject: settle(reject) });
      try {
        this.#write({ id, method, params });
      } catch (error) {
        this.#pending.get(id)?.reject(error);
      }
    });
  }

  respond(id, result) {
    this.#write({ id, result });
  }

  #rememberSettings(threadId, value) {
    if (!threadId || !value) return;
    const actual = { thread: { id: threadId }, cwd: value.cwd, sandboxPolicy: value.sandboxPolicy || value.sandbox, approvalPolicy: value.approvalPolicy, approvalsReviewer: value.approvalsReviewer };
    this.#threadSettings.set(threadId, actual);
    return actual;
  }

  async updateThreadSettings(threadId, settings, matches = () => false) {
    if (this.#settingsWaiters.has(threadId)) throw new Error('Codex 会话权限正在更新');
    let waiter;
    const observed = new Promise((resolve, reject) => { waiter = { resolve, reject }; });
    // The notification and RPC response may arrive in either order.
    observed.catch(() => {});
    this.#settingsWaiters.set(threadId, waiter);
    const timer = setTimeout(() => waiter.reject(new Error('Codex 实际权限回读超时')), 15000);
    try {
      await this.request('thread/settings/update', { threadId, ...settings });
      // Codex does not emit a change notification for an idempotent no-op.
      // Only reuse a native snapshot after a successful RPC and full validation.
      const known = this.#threadSettings.get(threadId);
      if (known && matches(known)) return known;
      return { ...(await observed), thread: { id: threadId } };
    } finally {
      clearTimeout(timer);
      if (this.#settingsWaiters.get(threadId) === waiter) this.#settingsWaiters.delete(threadId);
    }
  }

  reject(id) {
    this.#write({ id, error: { code: -32601, message: 'Unsupported by the Weixin channel' } });
  }

  #write(message) {
    if (!this.#child?.stdin.writable) throw new Error('Codex App Server 未连接');
    this.#child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  close() {
    const child = this.#child;
    if (!child) return this.#closed;
    child.kill();
    const timer = setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }, 2000);
    return this.#closed.finally(() => clearTimeout(timer));
  }
}
