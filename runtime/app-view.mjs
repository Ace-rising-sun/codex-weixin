import { readFile } from 'node:fs/promises';

const style = `
/* The document has intrinsic height. Only the app owns vertical scrolling. */
html,body{height:auto!important;min-height:0!important;margin:0;overflow:hidden!important}
main{box-sizing:border-box;width:100%;min-width:0;height:auto;max-height:var(--weixin-view-limit,600px);overflow-x:hidden;overflow-y:auto;overscroll-behavior:contain;scrollbar-gutter:stable;overflow-anchor:none}
header>div{min-width:0}
.result{max-height:none;overflow:visible}
`;

// This function is embedded inline so private local apps need no asset origin
// or additional browser dependency. Keep it independent of module bindings.
export function installAppView({ window, document }) {
  let context = {}, active = false, disposed = false, main, frame = null, observer, mutations, lastHeight = null;
  const positive = value => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
  const emit = height => window.parent.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: { height } }, '*');
  function layout() {
    frame = null;
    if (!active || disposed) return;
    const dimensions = context.containerDimensions || {};
    const fixed = positive(dimensions.height) ?? (context.displayMode === 'fullscreen' ? positive(dimensions.maxHeight) : null);
    const limit = fixed ?? positive(dimensions.maxHeight) ?? 600;
    const pixels = `${limit}px`;
    if (main.style.getPropertyValue('--weixin-view-limit') !== pixels) main.style.setProperty('--weixin-view-limit', pixels);
    const height = fixed ? pixels : 'auto';
    if (main.style.height !== height) main.style.height = height;
    if (fixed) { lastHeight = null; return; }
    // scrollHeight belongs to the content wrapper, never html/body or 100vh.
    // Its preferred height stays independent of the iframe's previous height.
    const preferred = Math.min(main.scrollHeight, limit);
    if (preferred > 0 && preferred !== lastHeight) { lastHeight = preferred; emit(preferred); }
  }
  function schedule() {
    if (active && !disposed && frame === null) frame = window.requestAnimationFrame(layout);
  }
  function hostChanged(event) {
    const message = event.data;
    if (event.source !== window.parent || message?.jsonrpc !== '2.0' || message.method !== 'ui/notifications/host-context-changed' || !message.params || typeof message.params !== 'object' || Array.isArray(message.params)) return;
    context = { ...context, ...message.params }; schedule();
  }
  window.addEventListener('message', hostChanged);
  window.addEventListener('resize', schedule);
  window.addEventListener('pagehide', () => {
    disposed = true;
    if (frame !== null) window.cancelAnimationFrame(frame);
    observer?.disconnect(); mutations?.disconnect();
    window.removeEventListener('message', hostChanged); window.removeEventListener('resize', schedule);
  }, { once: true });
  window.connectAppView = hostContext => {
    if (disposed) return;
    // A context notification may arrive while initialize is still pending.
    context = { ...(hostContext || {}), ...context };
    if (!active) {
      main = document.querySelector('main'); active = true;
      observer = new window.ResizeObserver(schedule); observer.observe(main);
      mutations = new window.MutationObserver(schedule);
      mutations.observe(main, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['open', 'hidden', 'style'] });
    }
    schedule();
  };
}

export async function appHtml(name) {
  if (!['settings', 'tasks', 'history'].includes(name)) throw new Error('未知界面');
  const html = await readFile(new URL(`./${name}.html`, import.meta.url), 'utf8');
  return html.replace('</head>', `<style>${style}</style><script>(${installAppView.toString()})({window,document});</script></head>`);
}
