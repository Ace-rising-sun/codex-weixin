import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

for (const name of ['settings', 'tasks', 'history']) {
  test(`${name} reports one preferred height after initialization and leaves width to the host`, async () => {
    const html = await readFile(new URL(`../runtime/${name}.html`, import.meta.url), 'utf8');
    const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
    const start = script.search(/\(async\s*\(\)\s*=>\s*\{/);
    assert.ok(start >= 0);
    const bootstrap = script.slice(start).split("window.addEventListener('pagehide'")[0];
    const sent = []; let initialize;
    const handshake = new Promise(resolve => { initialize = resolve; });
    const context = { request: () => handshake, window: { parent: { postMessage: message => sent.push(message) } },
      poll: async () => {}, refresh: async () => {}, notice: assert.fail, element: () => ({}) };
    const ready = vm.runInNewContext(bootstrap, context);
    assert.equal(sent.length, 0, 'size must not be reported before the handshake');
    initialize({}); await ready;
    assert.deepEqual(sent.map(message => message.method), ['ui/notifications/initialized', 'ui/notifications/size-changed']);
    assert.equal(sent[1].params.width, undefined);
    assert.ok(Number.isFinite(sent[1].params.height) && sent[1].params.height >= 300 && sent[1].params.height <= 720);
  });
}
