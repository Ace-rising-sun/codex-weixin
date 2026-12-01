import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Codex } from '../runtime/codex.mjs';

test('live settings readback handles either RPC/notification order, ignores other threads, and fails on exit', { timeout: 10000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'wx-settings-rpc-'));
  const executable = join(root, 'codex.cjs');
  await writeFile(executable, `
const {createInterface}=require('node:readline');
const out=value=>console.log(JSON.stringify(value));
createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);if(m.id===undefined)return;
 if(m.method!=='thread/settings/update'){out({id:m.id,result:{}});return;}
 if(m.params.model==='engine-exit'){process.exit(0);return;}
 if(m.params.model==='no-change'){out({id:m.id,result:{}});return;}
 out({method:'thread/settings/updated',params:{threadId:'other-thread',threadSettings:{approvalsReviewer:'wrong'}}});
 const notify=()=>out({method:'thread/settings/updated',params:{threadId:m.params.threadId,threadSettings:{approvalsReviewer:m.params.approvalsReviewer,sandboxPolicy:{type:'readOnly',networkAccess:false},approvalPolicy:'on-request'}}});
 if(m.params.model==='notification-first'){notify();setTimeout(()=>out({id:m.id,result:{}}),10);}
 else {out({id:m.id,result:{}});setTimeout(notify,10);}
});`);
  const app = new Codex({ executable, directory: root, onEvent() {}, onExit() {} });
  t.after(async () => { await app.close(); await rm(root, {recursive:true,force:true,maxRetries:10,retryDelay:50}); });
  await app.ready;
  for (const model of ['notification-first','response-first']) {
    const result = await app.updateThreadSettings('synthetic-thread', {model,approvalsReviewer:'auto_review'});
    assert.equal(result.thread.id,'synthetic-thread'); assert.equal(result.approvalsReviewer,'auto_review');
  }
  const pending = app.updateThreadSettings('synthetic-thread',{model:'response-first',approvalsReviewer:'user'});
  await assert.rejects(app.updateThreadSettings('synthetic-thread',{model:'response-first'}),/正在更新/);
  assert.equal((await pending).approvalsReviewer,'user');
  const unchanged = await app.updateThreadSettings('synthetic-thread',{model:'no-change',approvalsReviewer:'user'},actual=>actual.approvalsReviewer==='user');
  assert.equal(unchanged.approvalsReviewer,'user');
  await assert.rejects(app.updateThreadSettings('synthetic-thread',{model:'engine-exit'}),/已退出/);
});
