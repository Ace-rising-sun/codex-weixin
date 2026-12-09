import {realpath} from 'node:fs/promises';
import {workspaceKey} from './memory.mjs';

const fail=message=>{throw Object.assign(new Error(message),{controlFailure:true});};
export async function workspaceIdentity(directory){
  try{return workspaceKey(await realpath(directory));}
  catch{fail('工作目录不可用，请恢复目录或选择其他工作区。');}
}
function bindings(state){
  const value=state.workspaceSessions;
  if(value===undefined)return {};
  if(!value||typeof value!=='object'||Array.isArray(value))fail('工作区会话关联格式异常，原数据已保留，请检查本机状态。');
  return value;
}
export async function rememberedSession(state,key,directory,defaultDirectory){
  const identity=await workspaceIdentity(directory),map=bindings(state);
  if(!key)return {identity,thread:null};
  const own=state.history.filter(h=>h.accountKey===key);
  if(Object.hasOwn(map,identity)){
    const id=map[identity];if(id===null)return {identity,thread:null};
    const entry=own.find(h=>h.id===id);
    if(!entry||await workspaceIdentity(entry.workspace||defaultDirectory)!==identity)fail('该工作区记住的会话不可用或不属于当前账号，未新建会话。可用 /dir 目录 --new 明确开始新会话。');
    return {identity,thread:entry};
  }
  // Old versions have history but no per-workspace selection. The active
  // thread wins; otherwise migrate the most recently selected/used own thread.
  const recent=own.slice().sort((a,b)=>(b.id===state.thread?1:0)-(a.id===state.thread?1:0)||Math.max(b.lastSelectedAt||0,b.updatedAt||0,b.createdAt||0)-Math.max(a.lastSelectedAt||0,a.updatedAt||0,a.createdAt||0));
  for(const entry of recent){
    let entryIdentity;try{entryIdentity=await workspaceIdentity(entry.workspace||defaultDirectory);}catch{continue;}
    if(entryIdentity===identity)return {identity,thread:entry};
  }
  return {identity,thread:null};
}
export function selectWorkspaceSession(state,identity,id){
  state.workspaceSessions={...bindings(state),[identity]:id};
  if(id){const entry=state.history.find(h=>h.id===id);if(entry)entry.lastSelectedAt=Date.now();}
}
export function retainWorkspaceHistory(state){
  const selected=new Set(Object.values(bindings(state)).filter(id=>typeof id==='string'));
  const pinned=state.history.filter(h=>selected.has(h.id)).slice(0,200);
  state.history=[...pinned,...state.history.filter(h=>!selected.has(h.id)).slice(0,200-pinned.length)];
}
