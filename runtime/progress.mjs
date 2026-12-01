export function elapsedText(milliseconds) {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  if (!seconds) return '不足 1 秒';
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分 ${seconds % 60} 秒`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分 ${seconds % 60} 秒`;
}
export function resultWithDuration(text, job) {
  if (!job.threadId) return text;
  const wait = job.startedAt - job.createdAt;
  return `${text}\n\n⏱ 耗时：${elapsedText(job.finishedAt - job.startedAt)}${wait >= 1000 ? `（另排队 ${elapsedText(wait)}）` : ''}`;
}

// One serial lane for a channel's typing indicator. Cancellation is ordered
// before a replacement task's start; late completion cannot cancel its typing.
export class TypingIndicator {
  queue = Promise.resolve();
  pending = 0;
  serial(action) {
    this.pending++;
    this.queue = this.queue.then(action).catch(() => {}).finally(() => { this.pending--; });
    return this.queue;
  }
  start(owner, client, job, context) {
    if (this.active?.owner === owner) return;
    if (this.active) this.stop(this.active.owner);
    const lease = { owner, client, job, context, failed: false, refreshing: false };
    this.active = lease;
    const refresh = () => {
      if (lease.refreshing || lease.failed || this.active !== lease) return;
      lease.refreshing = true;
      void this.serial(async () => {
        try {
          if (this.active !== lease) return;
          lease.ticket ??= await client.typingTicket(job.sender, context());
          if (!lease.ticket || this.active !== lease) { lease.failed = true; return; }
          await client.setTyping(job.sender, lease.ticket, true);
        } catch { lease.failed = true; }
        finally { lease.refreshing = false; }
      });
    };
    lease.timer = setInterval(refresh, 5000); lease.timer.unref?.();
    refresh();
  }
  stop(owner) {
    const lease = this.active;
    if (!lease || lease.owner !== owner) return;
    this.active = null; clearInterval(lease.timer);
    return this.serial(async () => {
      if (lease.ticket) await lease.client.setTyping(lease.job.sender, lease.ticket, false);
    });
  }
}
