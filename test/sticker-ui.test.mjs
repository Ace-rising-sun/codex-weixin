import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
const html=await readFile(new URL('../runtime/settings.html',import.meta.url),'utf8');
const source=html.slice(html.indexOf('function stopStickerPreview('),html.indexOf("$('sticker-form').onsubmit"));
function fixture(){
 const nodes=new Map(),notices=[],readers=[];
 const $=id=>{if(!nodes.has(id))nodes.set(id,{value:'',hidden:false,files:[],handlers:{},addEventListener(name,fn){this.handlers[name]=fn;},removeAttribute(name){delete this[name];},reset(){}});return nodes.get(id);};
 class Reader{readyState=0;constructor(){readers.push(this);}readAsDataURL(file){this.file=file;this.readyState=1;}abort(){this.aborted=true;this.readyState=2;}finish(result='data:image/png;base64,cGljdHVyZQ=='){this.result=result;this.readyState=2;this.onload?.();}}
 const scope=vm.createContext({$,Date,destroyed:false,FileReader:Reader,stickerFile:null,stickerUploadRequest:null,stickerPreviewReader:null,window:{addEventListener(){}},notice:(message,error)=>notices.push({message,error})});
 vm.runInContext(source,scope);
 return {scope,$,readers,notices,paste(items){let prevented=false;$('sticker-paste').handlers.paste({clipboardData:{items},preventDefault(){prevented=true;}});return prevented;}};
}
const file=(name='image.png')=>({name,size:234,type:'image/png'});

test('clipboard image previews inline bytes only after decode, without a blob URL or file download',()=>{
 const f=fixture(),image=file();
 assert.equal(f.paste([{kind:'file',type:'image/png',getAsFile:()=>image}]),true);
 assert.equal(f.scope.stickerFile,image);assert.equal(f.$('sticker-draft-preview').hidden,true);assert.match(f.$('sticker-name').value,/粘贴表情/);
 f.readers[0].finish();assert.match(f.$('sticker-draft-preview').src,/^data:image\/png;base64,/);assert.equal(f.$('sticker-draft-preview').hidden,true);
 f.$('sticker-draft-preview').onload();assert.equal(f.$('sticker-draft-preview').hidden,false);assert.doesNotMatch(f.$('sticker-selection').textContent,/正在预览/);
 f.scope.clearStickerFile();assert.equal(f.scope.stickerFile,null);assert.equal(f.$('sticker-draft-preview').hidden,true);assert.equal(f.$('sticker-draft-preview').src,undefined);
});

test('late reads or image events cannot replace a newer selection or revive cleared previews',()=>{
 const f=fixture(),first=file('first.png'),second=file('second.png');f.scope.selectStickerFile(first);
 const oldLoad=f.$('sticker-draft-preview').onload;f.scope.selectStickerFile(second);assert.equal(f.readers[0].aborted,true);
 f.readers[0].finish('data:image/png;base64,b2xk');oldLoad();assert.equal(f.$('sticker-draft-preview').src,undefined);assert.equal(f.$('sticker-draft-preview').hidden,true);
 f.readers[1].finish('data:image/png;base64,bmV3');f.$('sticker-draft-preview').onload();assert.equal(f.$('sticker-draft-preview').hidden,false);assert.equal(f.$('sticker-name').value,'second');
 f.scope.selectStickerFile(first);f.scope.clearStickerFile();f.readers[2].finish();assert.equal(f.$('sticker-draft-preview').src,undefined);
});

test('read and decode failures hide the broken-image icon and retain a file for backend validation',()=>{
 const f=fixture(),image=file();f.scope.selectStickerFile(image);f.readers[0].onerror();assert.equal(f.$('sticker-draft-preview').hidden,true);assert.equal(f.scope.stickerFile,image);assert.match(f.notices.at(-1).message,/预览加载失败/);
 f.scope.selectStickerFile(image);f.readers[1].finish();f.$('sticker-draft-preview').onerror();assert.equal(f.$('sticker-draft-preview').hidden,true);assert.equal(f.$('sticker-draft-preview').src,undefined);assert.match(f.$('sticker-selection').textContent,/预览不可用/);
});

test('URL and HTML clipboard contents do not trigger fetches or replace a selected image',()=>{
 const f=fixture(),image=file('old.gif');f.scope.selectStickerFile(image);
 const item={kind:'string',type:'text/html',getAsString(){throw Error('must not read page HTML');}};
 assert.equal(f.paste([item]),false);assert.equal(f.scope.stickerFile,image);assert.match(f.notices.at(-1).message,/没有图片数据/);
 f.paste([{kind:'file',type:'image/png',getAsFile:()=>({name:'large.png',size:6*1024*1024})}]);assert.equal(f.scope.stickerFile,image);assert.match(f.notices.at(-1).message,/5 MB/);
});

test('paste target needs no clipboard permission and preview requires no blob origin permission',()=>{
 assert.match(html,/id="sticker-paste"[^>]*tabindex="0"/);assert.doesNotMatch(html,/navigator\.clipboard|clipboard\.read\(/);assert.doesNotMatch(html,/<input[^>]*id="sticker-file"[^>]*required/);
 assert.doesNotMatch(source,/createObjectURL|revokeObjectURL/);
});
