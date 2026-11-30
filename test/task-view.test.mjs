import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './bridge-fixture.mjs';
import { testControl } from './support.mjs';
import { accountKey } from '../runtime/tasks.mjs';

const key=accountKey({owner:'owner',bot:'bot'}),other=accountKey({owner:'other',bot:'bot'});
function seed(){const inbox=Array.from({length:35},(_,i)=>({id:'seed-'+i,taskId:'T'+String(i+1).padStart(8,'0'),accountKey:key,text:'job '+String(i+1).padStart(2,'0'),status:'completed',stage:'done',delivery:'sent',receipt:'sent',result:'private-result-'+i+'x'.repeat(2000),memoryUsed:[{id:'M0001',text:'private-memory'}],createdAt:1000+i,startedAt:1100+i,finishedAt:1200+i}));inbox.push({id:'foreign',taskId:'TFFFFFFFF',accountKey:other,text:'foreign-private-task',status:'completed',delivery:'sent',result:'foreign-result',createdAt:9999});return {accountKey:key,cursor:'',inbox,outbox:[],seen:[],history:[],thread:null};}

test('dedicated task list paginates all retained own tasks without results or private snapshots',{timeout:10000},async t=>{
 const f=await fixture(t,{state:seed()});
 const first=await testControl(f.home,'tasks');
 assert.equal(first.total,35);assert.equal(first.tasks.length,20);assert.equal(first.pages,2);assert.equal(first.tasks[0].title,'job 35');
 assert.doesNotMatch(JSON.stringify(first),/private-result|private-memory|foreign-private|foreign-result/);
 const second=await testControl(f.home,'tasks',{page:2});assert.equal(second.tasks.length,15);assert.equal(second.tasks.at(-1).title,'job 01');
 const found=await testControl(f.home,'tasks',{query:'t00000001'});assert.equal(found.matched,1);
 const result=await testControl(f.home,'task',{id:'T00000001'});assert.match(result.result,/private-result-0/);assert.deepEqual(result.memoryIds,['M0001']);
 assert.match((await testControl(f.home,'task',{id:'TFFFFFFFF'})).error,/未找到/);
 assert.equal((await f.calls()).length,0);
});

test('settings polling omits records while preserving independent configuration and diagnostics',{timeout:10000},async t=>{
 const f=await fixture(t,{state:seed()});
 const settings=await testControl(f.home,'settingsStatus');
 assert.equal(settings.settings.model,'gpt-6.2-sol');assert.equal(typeof settings.foregroundBusy,'boolean');assert.equal(settings.tasks,undefined);assert.equal(settings.history,undefined);
 assert.doesNotMatch(JSON.stringify(settings),/private-result|private-memory|foreign-private/);
 assert.equal((await f.status()).tasks.length,30);
});

test('task filters and argument validation remain read-only and account isolated',{timeout:10000},async t=>{
 const state=seed();state.inbox[0].status='failed';state.inbox[1].delivery='unknown';
 const f=await fixture(t,{state});
 const attention=await testControl(f.home,'tasks',{filter:'attention'});assert.equal(attention.matched,2);assert.equal(attention.counts.attention,2);
 const active=await testControl(f.home,'tasks',{filter:'active'});assert.equal(active.matched,0);
 assert.match((await testControl(f.home,'tasks',{page:0})).error,/页码无效/);
 assert.match((await testControl(f.home,'tasks',{filter:'wrong'})).error,/筛选/);
 assert.match((await testControl(f.home,'tasks',{query:'x'.repeat(121)})).error,/筛选/);
 assert.match((await testControl(f.home,'task',{id:'../private'})).error,/编号无效/);
 assert.equal((await f.calls()).length,0);
});

test('media records use searchable voice summaries and attachment names without exposing paths',{timeout:10000},async t=>{
 const state=seed();state.inbox.push({id:'voice',taskId:'T000000A1',accountKey:key,text:'',status:'completed',delivery:'sent',result:'saved',attachments:[{kind:'voice',transcript:'帮我整理本周的工作进展'}]});
 state.inbox.push({id:'file',taskId:'T000000A2',accountKey:key,text:'',status:'completed',delivery:'sent',result:'saved',attachments:[{kind:'file',name:'weekly-report.pdf',path:'/synthetic/private-report'}]});
 const f=await fixture(t,{state});const voice=await testControl(f.home,'tasks',{query:'本周'});assert.equal(voice.matched,1);assert.match(voice.tasks[0].title,/语音/);
 const file=await testControl(f.home,'tasks',{query:'weekly-report.pdf'});assert.equal(file.matched,1);assert.doesNotMatch(JSON.stringify(file),/synthetic\/private-report/);
});
