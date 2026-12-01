import { readFile } from 'node:fs/promises';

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
  return html.replace(slot, '<script id="app-layout">' + observeAppContentSize.toString() + '</script>');
}
