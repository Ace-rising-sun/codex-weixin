import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { observeAppContentSize, appHtml } from '../runtime/app-view.mjs';

function fixture(notify = () => {}) {
  const frames = new Map(); let sequence = 0, observer;
  const bounds = { width: 420, height: 500 }, sent = [];
  const scope = vm.createContext({
    requestAnimationFrame: callback => { const id = ++sequence; frames.set(id, callback); return id; },
    cancelAnimationFrame: id => frames.delete(id),
    ResizeObserver: class { constructor(callback) { this.callback = callback; observer = this; } observe(target) { this.target = target; } disconnect() { this.disconnected = true; } },
  });
  vm.runInContext(observeAppContentSize.toString(), scope);
  const main = { getBoundingClientRect: () => bounds };
  const stop = scope.observeAppContentSize(main, height => { sent.push(height); notify(height, observer); });
  const flush = () => { const queued = [...frames.values()]; frames.clear(); for (const callback of queued) callback(); };
  return { bounds, sent, observer, frames, stop, flush };
}

test('intrinsic content grows past the host viewport and shrinks when collapsed', () => {
  const f = fixture(); f.flush();
  f.bounds.height = 2400; f.observer.callback(); f.flush();
  f.bounds.height = 500; f.observer.callback(); f.flush();
  assert.deepEqual(f.sent, [500, 2400, 500]);
  f.bounds.height = 500.1; f.observer.callback(); f.flush();
  f.bounds.height = 500.8; f.observer.callback(); f.flush();
  assert.deepEqual(f.sent, [500, 2400, 500, 501]);
});

test('host viewport and chrome echoes cannot grow the content measurement', () => {
  let hostHeight = 1200;
  const f = fixture((height, observer) => { hostHeight = height + 24; observer.callback(); });
  for (let index = 0; index < 20; index++) f.flush();
  assert.equal(hostHeight, 524); assert.deepEqual(f.sent, [500]); assert.equal(f.frames.size, 0);
  f.bounds.width = 760; f.observer.callback(); f.flush();
  assert.deepEqual(f.sent, [500]);
});

test('resize bursts coalesce and hidden or closed views do not send layout updates', () => {
  const f = fixture();
  for (let index = 0; index < 20; index++) f.observer.callback();
  assert.equal(f.frames.size, 1);
  f.bounds.width = 0; f.flush(); assert.deepEqual(f.sent, []);
  f.bounds.width = 420; f.observer.callback(); f.flush(); assert.deepEqual(f.sent, [500]);
  f.bounds.height = 2400; f.observer.callback(); f.stop(); f.flush();
  f.observer.callback(); f.flush();
  assert.equal(f.observer.disconnected, true); assert.deepEqual(f.sent, [500]);
});

test('all delivered apps use natural document flow and the same inline observer', async () => {
  for (const name of ['settings', 'tasks', 'history']) {
    const html = await appHtml(name);
    assert.ok(html.includes('<script id="app-layout">' + observeAppContentSize.toString() + '</script>'));
    assert.doesNotMatch(html, /--weixin-view-limit|connectAppView|height:560px|height:100%|overflow-y:auto/);
    assert.match(html, /scrollbar-gutter:stable/);
    for (const script of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)) new vm.Script(script[1]);
  }
  await assert.rejects(appHtml('../account'), /Unknown/);
});

test('settings shows the actual UI release version independently of bridge status', async () => {
  const version = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version;
  assert.ok((await appHtml('settings')).includes(`<span id="app-version">v${version}</span>`));
});
