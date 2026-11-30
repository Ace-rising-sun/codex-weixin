import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

// Exercise the shipped renderer with only DOM operations replaced. This does not
// validate CSS layout; constrained-viewport browser checks cover that separately.
class Element {
  constructor(tag = 'div') { this.tag = tag; this.children = []; this.dataset = {}; this.scrollTop = 0; }
  append(...nodes) { for (const node of nodes) { node.parent = this; this.children.push(node); } }
  replaceChildren(...nodes) { for (const child of this.children) child.parent = null; this.children = []; this.append(...nodes); }
  remove() { if (this.parent) { this.parent.children = this.parent.children.filter(node => node !== this); this.parent = null; } }
  all() { return this.children.flatMap(node => [node, ...node.all()]); }
  querySelectorAll(selector) { return this.all().filter(node => selector === 'details[open]' && node.tag === 'details' && node.open); }
  querySelector(selector) { return this.all().find(node => selector === '.result' && node.className === 'result') || null; }
}
async function fixture() {
  const html = await readFile(new URL('../runtime/tasks.html', import.meta.url), 'utf8');
  const source = html.slice(html.indexOf('async function detail('), html.indexOf('function createCard('));
  const calls = []; const pending = [];
  const context = vm.createContext({ destroyed: false, document: { createElement: tag => new Element(tag) }, navigator: {}, notice() {},
    tool: () => { calls.push('detail'); return new Promise((resolve, reject) => pending.push({ resolve, reject })); } });
  vm.runInContext(source, context);
  const oldResult = new Element(); oldResult.className = 'result'; oldResult.textContent = 'saved result'; oldResult.scrollTop = 37;
  const section = new Element('details'); section.dataset.section = 'diagnostics'; section.open = true;
  const body = new Element(); body.append(oldResult, section);
  const card = { body, stamp: 'new', loadedStamp: 'old', element: { open: true }, task: { taskId: 'T00000001' } };
  const data = { result: 'saved result', summary: 'delivery changed', outputs: [], memoryIds: [] };
  return { card, oldResult, calls, pending, data, detail: force => context.detail(card, card.task, force) };
}

test('task refresh retains the saved result while pending and preserves expanded diagnostics and scroll', async () => {
  const f = await fixture();
  const refreshing = f.detail(); await f.detail();
  assert.equal(f.calls.length, 1);
  assert.ok(f.card.body.children.includes(f.oldResult), 'a slow response must not blank the existing result');
  f.pending.shift().resolve(f.data); await refreshing;
  assert.equal(f.card.body.querySelector('.result').scrollTop, 37);
  assert.equal(f.card.body.querySelectorAll('details[open]')[0].dataset.section, 'diagnostics');
  await f.detail(); assert.equal(f.calls.length, 1, 'unchanged polling must not fetch the result again');
});

test('failed detail reads keep the result and wait for an explicit retry or new status', async () => {
  const f = await fixture();
  const reading = f.detail(); f.pending.shift().reject(new Error('read failed')); await reading;
  assert.ok(f.card.body.children.includes(f.oldResult));
  const length = f.card.body.children.length;
  await f.detail(); assert.equal(f.calls.length, 1);
  const retry = f.detail(true);
  assert.equal(f.card.body.children.length, length, 'retry feedback replaces the previous feedback');
  f.pending.shift().resolve(f.data); await retry;
  f.card.stamp = 'changed';
  const updated = f.detail(); assert.equal(f.calls.length, 3);
  f.pending.shift().resolve(f.data); await updated;
});
