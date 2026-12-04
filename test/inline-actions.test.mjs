import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { createInlineConfirmation, appHtml } from '../runtime/app-view.mjs';

class Element {
  constructor(tag) { this.tagName = tag; this.children = []; this.style = {}; this.hidden = false; this.disabled = false; this.isConnected = true; this.value = ''; }
  setAttribute(name, value) { this[name] = value; }
  append(...children) { for (const child of children) { child.parentNode = this; this.children.push(child); } }
  insertBefore(child, next) { child.parentNode = this; const index = this.children.indexOf(next); this.children.splice(index < 0 ? this.children.length : index, 0, child); }
  replaceChildren() { this.children = []; }
  remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(child => child !== this); this.isConnected = false; }
  focus() { this.focused = true; }
}
function environment() {
  const lifecycle = {}, document = { createElement: tag => new Element(tag), defaultView: { addEventListener: (name, action) => { lifecycle[name] = action; } } };
  const confirm = createInlineConfirmation(document), root = new Element('div'), anchor = new Element('button'); root.append(anchor);
  return { document, confirm, root, anchor, lifecycle, panel: () => root.children.find(child => child.className === 'inline-confirm') };
}

test('inline confirmation requires an explicit choice, supports cancellation and never calls native dialogs', async () => {
  const f = environment();
  const accepted = f.confirm(f.anchor, '删除示例？', '确认删除');
  assert.equal(f.anchor.hidden, true); assert.equal(f.panel().children[0].textContent, '删除示例？');
  f.panel().children[1].onclick(); assert.equal(await accepted, true); assert.equal(f.anchor.hidden, false); assert.equal(f.panel(), undefined);
  const live = f.confirm(f.anchor, '任务仍在执行？'); f.anchor.disabled = true; f.panel().children[2].onclick(); assert.equal(await live, false); assert.equal(f.anchor.disabled, true); f.anchor.disabled = false;
  const cancelled = f.confirm(f.anchor, '删除示例？'); f.panel().children[2].onclick(); assert.equal(await cancelled, false);
  const escaped = f.confirm(f.anchor, '删除示例？'); f.panel().onkeydown({ key: 'Escape', preventDefault() {} }); assert.equal(await escaped, false);
});

test('only one confirmation survives and detached or closed-page actions cannot be accepted', async () => {
  const f = environment(), first = f.confirm(f.anchor, 'first'), second = f.confirm(f.anchor, 'second');
  assert.equal(await first, false); f.lifecycle.pagehide(); assert.equal(await second, false);
  const third = f.confirm(f.anchor, 'third'); f.anchor.isConnected = false; f.panel().children[1].onclick(); assert.equal(await third, false);
  assert.equal(await f.confirm(f.anchor, 'detached'), false);
});

function stickerFixture(failure = false) {
  const f = environment(), nodes = new Map(), calls = [], notices = [];
  const $ = id => { if (!nodes.has(id)) nodes.set(id, new Element('div')); return nodes.get(id); };
  const key = 'fixture-key', entry = { id: 'S' + 'a'.repeat(32), name: '原名称', preview: 'data:image/png;base64,cGljdHVyZQ==' };
  const data = { bindingKey: key, limit: 50, entries: [entry] };
  const tool = async (name, args) => { calls.push({ name, args }); if (failure) throw Error('保存失败，请重试'); return { ...data, entries: args.action === 'delete' ? [] : [{ ...entry, name: args.name }] }; };
  const scope = vm.createContext({ document: f.document, $, confirmInline: f.confirm, stickerBinding: null, stickerLoaded: false, latestData: { bindingKey: key }, tool, notice: message => notices.push(message) });
  return { ...f, $, scope, data, calls, notices };
}
const html = await readFile(new URL('../runtime/settings.html', import.meta.url), 'utf8');
const render = html.slice(html.indexOf('function renderStickers(data)'), html.indexOf('async function refreshStickers()'));

test('sticker rename edits in the card, cancels without writing, and saves through the bound API', async () => {
  const f = stickerFixture(); vm.runInContext(render, f.scope); f.scope.renderStickers(f.data);
  let card = f.$('sticker-list').children[0], buttons = card.children[3], editor = card.children[4];
  buttons.children[0].onclick(); assert.equal(editor.hidden, false); assert.equal(buttons.hidden, true);
  editor.children[0].children[0].value = '新名称'; editor.children[3].onclick(); assert.equal(f.calls.length, 0); assert.equal(editor.hidden, true);
  buttons.children[0].onclick(); editor.children[0].children[0].value = '新名称'; await editor.onsubmit({ preventDefault() {} });
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0].args.action, 'rename'); assert.equal(f.calls[0].args.bindingKey, f.data.bindingKey);
  assert.equal(f.$('sticker-list').children[0].children[1].textContent, '新名称'); assert.equal(f.notices.at(-1), '表情已改名');
});

test('failed rename preserves its editor and draft; deleting requires a page-level explicit confirmation', async () => {
  const f = stickerFixture(true); vm.runInContext(render, f.scope); f.scope.renderStickers(f.data);
  const card = f.$('sticker-list').children[0], buttons = card.children[3], editor = card.children[4];
  buttons.children[0].onclick(); editor.children[0].children[0].value = '保留草稿'; await editor.onsubmit({ preventDefault() {} });
  assert.equal(editor.hidden, false); assert.equal(editor.children[0].children[0].value, '保留草稿'); assert.match(editor.children[1].textContent, /保存失败/);
  const g = stickerFixture(); vm.runInContext(render, g.scope); g.scope.renderStickers(g.data);
  const remove = g.$('sticker-list').children[0].children[3].children[1];
  const cancel = remove.onclick(); remove.parentNode.children.find(e => e.className === 'inline-confirm').children[2].onclick(); await cancel; assert.equal(g.calls.length, 0);
  const accepted = remove.onclick(); remove.parentNode.children.find(e => e.className === 'inline-confirm').children[1].onclick(); await accepted;
  assert.equal(g.calls[0].args.action, 'delete'); assert.equal(g.$('sticker-list').children.length, 0);
});

test('all app actions avoid native dialogs and settings/tasks include the shared confirmation code', async () => {
  for (const name of ['settings', 'tasks', 'history']) {
    const page = await appHtml(name); assert.doesNotMatch(page, /\b(?:prompt|confirm|alert)\s*\(/);
    if (name !== 'history') assert.match(page, /const confirmInline = /);
  }
});
