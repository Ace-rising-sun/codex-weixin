import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const html = await readFile(new URL('../runtime/settings.html', import.meta.url), 'utf8');
const script = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].at(-1)[1];
const logic = script.slice(script.indexOf('function values()'), script.indexOf('function render(data)'));
const fields = vm.runInNewContext('(' + script.match(/const fields=(\{[^\n]+\});/)[1] + ')');
const defaults = { workspace: '/example/project', model: 'example-model', effort: 'high', sandbox: 'workspace-write', approvalsReviewer: 'user', emojiEnabled:false,stickersEnabled:false,roleName:'',receiptTemplate:'已接收，Codex 正在处理。',persona: '', timeoutMinutes: 0, messageMode: 'immediate', maxMediaMb: 20, memoryDirectory: '/example/memory', memoryCapacity: 100, autoMemory: false };
function fixture() {
  const elements = new Map([...html.matchAll(/\bid="([^"]+)"/g)].map(match => [match[1], { value: '', checked: false, hidden: false, disabled: false, textContent: '', dataset: {} }]));
  const radios = selector => selector.includes('permission-sandbox') ? ['read-only','workspace-write','danger-full-access'].map(value => ({ value })) : ['user','auto_review'].map(value => ({ value }));
  const state = { booleanFields:new Set(['autoMemory','emojiEnabled','stickersEnabled']), fields, savedSettings: null, latestData: null, foregroundBusy: false, saving: false, conflict: false, structuredClone, document: { querySelectorAll: radios }, $: id => { assert.ok(elements.has(id), id); return elements.get(id); } };
  const context = vm.createContext(state);
  vm.runInContext(logic, context);
  context.latestData = { permissions: { desired: { sandbox:'workspace-write',approvalsReviewer:'user' }, actual: { sandbox:'workspace-write',approvalsReviewer:'user',networkAccess:false }, status:'applied',workspace:'/example/project' } };
  context.fill({ ...defaults });
  return { context, get: id => elements.get(id) };
}

test('unsaved approval choices do not masquerade as current effective permissions', () => {
  const f = fixture();
  f.get('approvals-reviewer').value = 'auto_review'; f.context.updateForm();
  assert.equal(f.get('save').disabled, false);
  assert.match(f.get('permission-actual').textContent, /由我确认/);
  assert.match(f.get('reviewer-help').textContent, /由 Codex 审查/);
  f.context.latestData.permissions = { ...f.context.latestData.permissions, desired: {sandbox:'workspace-write',approvalsReviewer:'auto_review'}, status:'pending' };
  f.context.renderPermissions(f.context.latestData);
  assert.equal(f.get('permission-phase').textContent, '下轮生效');
  assert.match(f.get('permission-actual').textContent, /由我确认/);
});

test('in-flight permission changes can save for the next turn; unrelated changes remain guarded', () => {
  const f = fixture(); f.context.foregroundBusy = true;
  f.get('approvals-reviewer').value = 'auto_review'; f.context.updateForm();
  assert.equal(f.get('save').disabled, false); assert.match(f.get('save').textContent, /下轮生效/);
  f.get('model').value = 'other-model'; f.context.updateForm();
  assert.equal(f.get('save').disabled, true); assert.match(f.get('dirty-label').textContent, /其他设置/);
});

test('full access removes contradictory review choices and failed verification is visible', () => {
  const f = fixture(); f.get('sandbox').value = 'danger-full-access'; f.context.updateForm();
  assert.equal(f.get('reviewer-field').hidden, true); assert.equal(f.get('full-access-help').hidden, false);
  f.context.latestData.permissions = { desired:{sandbox:'danger-full-access',approvalsReviewer:'user'}, actual:null, status:'error',error:'权限未确认',workspace:'/example/project' };
  f.context.renderPermissions(f.context.latestData);
  assert.equal(f.get('permission-phase').textContent, '未应用');
  assert.equal(f.get('permission-feedback').textContent, '权限未确认');
  assert.match(f.get('permission-actual').textContent, /尚未取得/);
});

test('persona and receipt drafts preview the role name without changing saved settings',()=>{
 const f=fixture();f.get('role-name').value='小玉';f.get('receipt-template').value='{角色名}收到，马上看看。';f.context.updateForm();
 assert.equal(f.get('receipt-preview').textContent,'小玉收到，马上看看。');assert.equal(f.context.savedSettings.roleName,'');assert.equal(f.get('save').disabled,false);
 f.context.foregroundBusy=true;f.context.updateForm();assert.equal(f.get('save').disabled,true);
 f.context.fill({...defaults});assert.equal(f.get('receipt-preview').textContent,'已接收，Codex 正在处理。');
});

test('successful own saves adopt the normalized baseline without a false external conflict',()=>{
 const f=fixture();f.get('role-name').value='小玉';const submitted=f.context.values();const saved={...defaults,...submitted};
 f.context.conflict=true;f.context.acceptSaved(saved,submitted);assert.equal(f.context.conflict,false);assert.equal(f.context.dirty(),false);assert.equal(f.get('save').disabled,true);
});

test('typing during an in-flight save keeps the newer draft while advancing its saved baseline',()=>{
 const f=fixture();f.get('role-name').value='小玉';const submitted=f.context.values();f.get('role-name').value='小玉二号';
 f.context.acceptSaved({...defaults,...submitted},submitted);assert.equal(f.get('role-name').value,'小玉二号');assert.equal(f.context.savedSettings.roleName,'小玉');assert.equal(f.context.conflict,false);assert.equal(f.context.dirty(),true);assert.equal(f.get('save').disabled,false);
});

test('expression switches are boolean drafts and join the existing save and discard flow',()=>{
 const f=fixture();assert.equal(f.context.dirty(),false);f.get('emoji-enabled').checked=true;f.get('stickers-enabled').checked=true;f.context.updateForm();
 assert.equal(f.context.values().emojiEnabled,true);assert.equal(f.context.values().stickersEnabled,true);assert.equal(f.get('save').disabled,false);
 f.context.fill({...defaults});assert.equal(f.get('emoji-enabled').checked,false);assert.equal(f.get('stickers-enabled').checked,false);assert.equal(f.context.dirty(),false);
});
