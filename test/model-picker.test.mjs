import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';

const html=await readFile(new URL('../runtime/settings.html',import.meta.url),'utf8');
const source=html.slice(html.indexOf('let availableModels='),html.indexOf('for(const id of Object.values(fields))'));
const models=Array.from({length:8},(_,i)=>({model:i?'model-'+i:'current-model',name:'模型 '+i,efforts:i?['minimal','max']:['low','high'],defaultEffort:i?'minimal':'high'}));
function fixture(){
 const nodes=new Map();let reads=0,fail=false,updates=0;
 function element(select=false){let value='';return {hidden:false,disabled:false,textContent:'',children:[],handlers:{},replacements:0,
   get options(){return select?this.children:undefined;},get value(){return value;},set value(next){value=select&&!this.children.some(o=>o.value===next)?'':next;},
   replaceChildren(...children){this.children=children;this.replacements++;if(select&&!children.some(o=>o.value===value))value=children[0]?.value||'';},
   addEventListener(name,fn){this.handlers[name]=fn;},focus(){this.focused=true;}};}
 for(const id of ['model','model-picker','effort','refresh-models','model-status'])nodes.set(id,element(['model-picker','effort'].includes(id)));
 const $=id=>nodes.get(id);$('model').value='current-model';$('effort').replaceChildren(...['low','high'].map(value=>({value})));$('effort').value='high';
 const scope=vm.createContext({$,JSON,document:{createElement:()=>element()},updateForm:()=>updates++,tool:async name=>{assert.equal(name,'weixin.models');reads++;if(fail)throw Error('模型读取失败');return {models};}});
 vm.runInContext(source,scope);scope.renderModelPicker();return {$,scope,fail(){fail=true;},reads:()=>reads,updates:()=>updates};
}

test('all eight models remain selectable with a populated current ID; refresh does not change the saved draft',async()=>{
 const f=fixture();await f.$('refresh-models').onclick();
 assert.deepEqual(f.$('model-picker').options.slice(0,8).map(o=>o.value),models.map(m=>m.model));
 assert.equal(f.$('model-picker').value,'current-model');assert.equal(f.$('model').value,'current-model');assert.equal(f.$('effort').value,'high');assert.equal(f.$('model').hidden,true);
 assert.match(f.$('model-status').textContent,/8.*全部/);assert.equal(f.updates(),0);
 assert.doesNotMatch(html,/<datalist|list="model-list"/);
});
test('choosing a different prefix updates the actual model field and its advertised reasoning efforts',async()=>{
 const f=fixture();await f.$('refresh-models').onclick();f.$('model-picker').value='model-7';f.$('model-picker').onchange();
 assert.equal(f.$('model').value,'model-7');assert.equal(f.$('effort').value,'minimal');assert.deepEqual(f.$('effort').options.map(o=>o.value),['minimal','max']);assert.equal(f.$('model').hidden,true);
});
test('manual IDs stay editable and survive catalog refresh without being replaced by the first option',async()=>{
 const f=fixture();await f.$('refresh-models').onclick();f.$('model-picker').value='__manual__';f.$('model-picker').onchange();assert.equal(f.$('model').hidden,false);assert.equal(f.$('model').focused,true);
 f.$('model').value='custom-provider/model';f.$('model').handlers.change();await f.$('refresh-models').onclick();
 assert.equal(f.$('model').value,'custom-provider/model');assert.equal(f.$('model-picker').value,'__manual__');assert.equal(f.$('model').hidden,false);
});
test('unchanged polling preserves the dropdown nodes and external saved model changes update its selection',async()=>{
 const f=fixture();await f.$('refresh-models').onclick();const count=f.$('model-picker').replacements;
 for(let i=0;i<20;i++)f.scope.renderModelPicker();assert.equal(f.$('model-picker').replacements,count);
 f.$('model').value='model-3';f.scope.renderModelPicker();assert.equal(f.$('model-picker').value,'model-3');
});
test('catalog failure retains the existing choices and custom current IDs remain explicit',async()=>{
 const f=fixture();f.$('model').value='custom-current';await f.$('refresh-models').onclick();assert.equal(f.$('model-picker').value,'custom-current');assert.match(f.$('model-picker').options[0].textContent,/自定义/);
 f.fail();await f.$('refresh-models').onclick();assert.equal(f.$('model-picker').options.length,10);assert.equal(f.$('model').value,'custom-current');assert.equal(f.$('refresh-models').disabled,false);assert.match(f.$('model-status').textContent,/失败/);
});
