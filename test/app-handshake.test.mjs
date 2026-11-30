import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { appHtml } from '../runtime/app-view.mjs';

for (const name of ['settings', 'tasks', 'history']) {
  test(`${name} connects host sizing after initialization`, async () => {
    const html = await appHtml(name);
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(match => match[1]);
    assert.equal(scripts.length, 2, 'the resource must include the shared viewport controller');
    new vm.Script(scripts[0]);
    const script = scripts[1];
    const start = script.search(/\(async\s*\(\)\s*=>\s*\{/);
    assert.ok(start >= 0);
    const bootstrap = script.slice(start).split("window.addEventListener('pagehide'")[0];
    const sent = [], connected = []; let initialize;
    const handshake = new Promise(resolve => { initialize = resolve; });
    const context = { request: () => handshake, window: { parent: { postMessage: message => sent.push(message) }, connectAppView: value => connected.push(value) },
      poll: async () => {}, refresh: async () => {}, notice: assert.fail, element: () => ({}) };
    const ready = vm.runInNewContext(bootstrap, context);
    assert.equal(sent.length, 0); assert.equal(connected.length, 0);
    const hostContext = { containerDimensions: { height: 900, width: 700 } };
    initialize({ hostContext }); await ready;
    assert.deepEqual(sent.map(message => message.method), ['ui/notifications/initialized']);
    assert.equal(connected[0], hostContext);
  });
}
