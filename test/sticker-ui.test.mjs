import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
const html=await readFile(new URL('../runtime/settings.html',import.meta.url),'utf8');
const source=html.slice(html.indexOf('function clearStickerFile('),html.indexOf("$('sticker-form').onsubmit"));
function fixture(){
 const nodes=new Map();const revoked=[],notices=[];
 const $=id=>{if(!nodes.has(id))nodes.set(id,{value:'',hidden:false,files:[],handlers:{},addEventListener(name,fn){this.handlers[name]=fn;},removeAttribute(name){delete this[name];},reset(){}});return nodes.get(id);};
 const scope=vm.createContext({$,Date,stickerFile:null,stickerUploadRequest:null,stickerPreviewUrl:null,URL:{createObjectURL:()=> 'blob:synthetic-preview',revokeObjectURL:url=>revoked.push(url)},window:{addEventListener(){}},notice:(message,error)=>notices.push({message,error})});
 vm.runInContext(source,scope);
 return {scope,$,revoked,notices,paste(items){let prevented=false;$('sticker-paste').handlers.paste({clipboardData:{items},preventDefault(){prevented=true;}});return prevented;}};
}

test('clipboard image bytes select a preview and upload name without a file download',()=>{
 const f=fixture(),file={name:'image.png',size:234,type:'image/png'};
 assert.equal(f.paste([{kind:'file',type:'image/png',getAsFile:()=>file}]),true);
 assert.equal(f.scope.stickerFile,file);assert.equal(f.$('sticker-draft-preview').src,'blob:synthetic-preview');assert.equal(f.$('sticker-draft-preview').hidden,false);assert.match(f.$('sticker-name').value,/粘贴表情/);assert.match(f.notices.at(-1).message,/静态帧/);
 f.scope.clearStickerFile();assert.equal(f.scope.stickerFile,null);assert.equal(f.$('sticker-draft-preview').hidden,true);assert.deepEqual(f.revoked,['blob:synthetic-preview']);
});

test('URL and HTML clipboard contents do not trigger fetches or replace a selected image',()=>{
 const f=fixture(),file={name:'old.gif',size:234,type:'image/gif'};f.scope.selectStickerFile(file);
 const item={kind:'string',type:'text/html',getAsString(){throw Error('must not read page HTML');}};
 assert.equal(f.paste([item]),false);assert.equal(f.scope.stickerFile,file);assert.match(f.notices.at(-1).message,/没有图片数据/);
 f.paste([{kind:'file',type:'image/png',getAsFile:()=>({name:'large.png',size:6*1024*1024})}]);assert.equal(f.scope.stickerFile,file);assert.match(f.notices.at(-1).message,/5 MB/);
});

test('library offers an explicit focusable paste target and never invokes clipboard permission APIs',()=>{
 assert.match(html,/id="sticker-paste"[^>]*tabindex="0"/);assert.doesNotMatch(html,/navigator\.clipboard|clipboard\.read\(/);assert.doesNotMatch(html,/<input[^>]*id="sticker-file"[^>]*required/);
});
