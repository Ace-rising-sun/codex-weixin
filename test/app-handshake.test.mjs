import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { appHtml } from '../runtime/app-view.mjs';

for (const name of ['settings', 'tasks', 'history']) {
  test(`${name} measures natural content after initialization and releases the observer`, async () => {
    const html = await appHtml(name);
    const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map(match => match[1]);
    assert.ok(scripts.length >= 2);
    const script = scripts.at(-1);
    const start = script.search(/\(async\s*\(\)\s*=>\s*\{/);
    assert.ok(start >= 0);
    const tail = script.slice(start), end = tail.indexOf('})();'); assert.ok(end >= 0);
    const bootstrap = tail.slice(0, end + 5);
    const sent = [], frames = new Map(); let initialize, observer, teardown, frame = 0;
    const main = { getBoundingClientRect: () => ({ width: 420, height: 1800 }) };
    const scope = vm.createContext({ request: () => new Promise(resolve => { initialize = resolve; }),
      document: { querySelector: selector => { assert.equal(selector, 'main'); return main; } },
      requestAnimationFrame: callback => { frames.set(++frame, callback); return frame; }, cancelAnimationFrame: id => frames.delete(id),
      ResizeObserver: class { constructor(callback) { this.callback = callback; observer = this; } observe(target) { assert.equal(target, main); } disconnect() { this.disconnected = true; } },
      window: { parent: { postMessage: message => sent.push(message) }, addEventListener: (name, callback) => { assert.equal(name, 'pagehide'); teardown = callback; } },
      poll: async () => {}, refresh: async () => {}, notice: assert.fail, element: () => ({}) });
    vm.runInContext(scripts[0], scope);
    const ready = vm.runInContext(bootstrap, scope);
    assert.equal(sent.length, 0); assert.equal(observer, undefined);
    initialize({ hostContext: { containerDimensions: { maxHeight: 300 } } }); await ready;
    for (const callback of frames.values()) callback(); frames.clear();
    assert.deepEqual(sent.map(message => message.method), ['ui/notifications/initialized', 'ui/notifications/size-changed']);
    assert.equal(sent[1].params.height, 1800, 'the native host owns viewport clipping and scrolling');
    assert.equal(sent[1].params.width, undefined);
    teardown(); assert.equal(observer.disconnected, true);
  });
}
