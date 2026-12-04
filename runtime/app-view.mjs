import { readFile } from 'node:fs/promises';

export function createInlineConfirmation(document) {
  let cancel = null;
  const confirm = (anchor, message, label = '确认') => {
    cancel?.();
    if (!anchor.isConnected) return Promise.resolve(false);
    return new Promise(resolve => {
      const panel = document.createElement('div');
      panel.className = 'inline-confirm';
      panel.setAttribute('role', 'group');
      panel.setAttribute('aria-label', '确认操作');
      panel.style.cssText = 'flex-basis:100%;width:100%;padding:12px;border:1px solid var(--line);border-radius:10px;background:var(--surface);margin:8px 0;';
      const text = document.createElement('p'); text.textContent = message;
      const yes = document.createElement('button'); yes.type = 'button'; yes.textContent = label; yes.className = 'danger';
      const no = document.createElement('button'); no.type = 'button'; no.textContent = '取消';
      const wasHidden = anchor.hidden;
      anchor.hidden = true;
      const finish = accepted => {
        if (cancel !== dismiss) return;
        const connected = anchor.isConnected;
        cancel = null; panel.remove(); anchor.hidden = wasHidden;
        if (connected) anchor.focus();
        resolve(accepted && connected);
      };
      const dismiss = () => finish(false);
      cancel = dismiss;
      yes.onclick = () => finish(true); no.onclick = dismiss;
      panel.onkeydown = event => { if (event.key === 'Escape') { event.preventDefault(); dismiss(); } };
      panel.append(text, yes, no);
      anchor.parentNode.insertBefore(panel, anchor.nextSibling);
      no.focus();
    });
  };
  confirm.cancel = () => cancel?.();
  document.defaultView.addEventListener('pagehide', confirm.cancel, { once: true });
  return confirm;
}

export function observeAppContentSize(content, notify) {
  let frame = null;
  let lastHeight = 0;
  let stopped = false;
  const schedule = () => {
    if (stopped || frame !== null) return;
    frame = requestAnimationFrame(() => {
      frame = null;
      if (stopped) return;
      const bounds = content.getBoundingClientRect();
      const height = Math.ceil(bounds.height);
      // Body scrollHeight can include the host's previous iframe height and feed it back.
      if (bounds.width <= 0 || height <= 0 || height === lastHeight) return;
      lastHeight = height;
      notify(height);
    });
  };
  const observer = new ResizeObserver(schedule);
  observer.observe(content);
  schedule();
  return () => { stopped = true; observer.disconnect(); if (frame !== null) cancelAnimationFrame(frame); };
}

export async function appHtml(name) {
  if (!['settings', 'tasks', 'history'].includes(name)) throw new Error('Unknown app view');
  const html = await readFile(new URL(`./${name}.html`, import.meta.url), 'utf8');
  const slot = '<script id="app-layout"></script>';
  if (!html.includes(slot)) throw new Error('App layout entry is missing');
  return html.replace(slot, '<script id="app-layout">' + observeAppContentSize.toString() + '</script>' +
    (name === 'history' ? '' : '<script>const confirmInline = (' + createInlineConfirmation.toString() + ')(document);</script>'));
}
