import test from 'node:test';
import assert from 'node:assert/strict';
import { installAppView } from '../runtime/app-view.mjs';

function fixture({ content = 400, viewport = 300, feedback = false } = {}) {
  let natural = content, sequence = 0, observer, mutations;
  const frames = new Map(), listeners = new Map(), sent = [], properties = new Map();
  const style = { getPropertyValue: key => properties.get(key) || '', setProperty: (key, value) => { properties.set(key, value); mutations?.callback(); } };
  let assignedHeight = '';
  Object.defineProperty(style, 'height', { get: () => assignedHeight, set: value => { assignedHeight = value; observer?.callback(); mutations?.callback(); } });
  const main = { style, get scrollHeight() { return Math.max(natural, Number.parseFloat(assignedHeight) || 0); } };
  const window = {
    innerHeight: viewport,
    parent: { postMessage: message => { sent.push(message); if (feedback) { window.innerHeight = message.params.height; dispatch('resize', {}); } } },
    requestAnimationFrame: callback => { const id = ++sequence; frames.set(id, callback); return id; }, cancelAnimationFrame: id => frames.delete(id),
    addEventListener: (name, callback) => listeners.set(name, callback), removeEventListener: name => listeners.delete(name),
    ResizeObserver: class { constructor(callback) { this.callback = callback; this.disconnected = false; observer = this; } observe(target) { assert.equal(target, main); } disconnect() { this.disconnected = true; } },
    MutationObserver: class { constructor(callback) { this.callback = callback; this.disconnected = false; mutations = this; } observe(target) { assert.equal(target, main); } disconnect() { this.disconnected = true; } },
  };
  const document = { querySelector: name => { assert.equal(name, 'main'); return main; } };
  function dispatch(name, event) { listeners.get(name)?.(event); }
  function changed(params, source = window.parent) { dispatch('message', { source, data: { jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params } }); }
  function flush() { let count = 0; while (frames.size) { assert.ok(count++ < 20, 'layout feedback did not settle'); const callbacks = [...frames.values()]; frames.clear(); for (const callback of callbacks) callback(); } }
  installAppView({ window, document });
  return { window, main, sent, flush, changed, connect: context => { window.connectAppView(context); flush(); },
    content: value => { natural = value; mutations.callback(); flush(); }, resize: value => { window.innerHeight = value; dispatch('resize', {}); flush(); },
    close: () => dispatch('pagehide', {}), observers: () => [observer, mutations] };
}

test('content sizing settles under host resize feedback and does not echo viewport height', () => {
  const f = fixture({ content: 420, viewport: 250, feedback: true }); f.connect({});
  assert.deepEqual(f.sent.map(message => message.params), [{ height: 420 }]);
  assert.equal(f.main.style.height, 'auto');
  f.resize(1200);
  assert.equal(f.main.style.getPropertyValue('--weixin-view-limit'), '600px');
  assert.equal(f.sent.length, 1, 'dragging a tall frame must not report its old height as content');
});

test('fixed host heights fill resized containers without requesting another host resize', () => {
  const f = fixture({ content: 3000, viewport: 1200 }); f.connect({ containerDimensions: { height: 1200 } });
  assert.equal(f.main.style.height, '1200px'); assert.equal(f.sent.length, 0);
  f.window.innerHeight = 320; f.changed({ containerDimensions: { height: 320 } }); f.flush();
  assert.equal(f.main.style.height, '320px'); assert.equal(f.sent.length, 0);
});

test('flexible caps and content changes use bounded preferred heights', () => {
  const f = fixture({ content: 3000, viewport: 1200 }); f.connect({ containerDimensions: { maxHeight: 1100 } });
  assert.equal(f.main.style.getPropertyValue('--weixin-view-limit'), '1100px');
  assert.equal(f.sent.at(-1).params.height, 1100);
  f.resize(240); f.changed({ containerDimensions: { maxHeight: 240 } }); f.flush();
  assert.equal(f.main.style.getPropertyValue('--weixin-view-limit'), '240px'); assert.equal(f.sent.at(-1).params.height, 240);
  f.content(180); assert.equal(f.sent.at(-1).params.height, 180);
  f.content(2500); assert.equal(f.sent.at(-1).params.height, 240);
});

test('late host context is retained and fullscreen exit removes the old fixed height', () => {
  const f = fixture({ content: 2000, viewport: 1000 });
  f.changed({ displayMode: 'fullscreen', containerDimensions: { maxHeight: 1000 } });
  f.connect({ displayMode: 'inline', containerDimensions: { maxHeight: 500 } });
  assert.equal(f.main.style.height, '1000px');
  f.window.innerHeight = 400; f.changed({ displayMode: 'inline', containerDimensions: { maxHeight: 400 } }); f.flush();
  assert.equal(f.main.style.height, 'auto'); assert.equal(f.sent.at(-1).params.height, 400);
});

test('foreign context cannot change layout and disposal stops observers and queued work', () => {
  const f = fixture(); f.connect({});
  f.changed({ containerDimensions: { height: 9999 } }, {}); f.flush(); assert.equal(f.main.style.height, 'auto');
  const count = f.sent.length; f.close();
  assert.ok(f.observers().every(observer => observer.disconnected));
  f.resize(900); f.content(2000); assert.equal(f.sent.length, count);
});
