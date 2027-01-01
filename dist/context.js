'use strict';

function estimateTokens(value) {
  return Math.ceil(Buffer.byteLength(JSON.stringify(value ?? ''), 'utf8') / 4);
}

function clipText(value, limit) {
  if (typeof value !== 'string' || value.length <= limit) return {value, changed:false};
  if (limit < 64) return {value:value.slice(0, Math.max(0, limit)), changed:true};
  const marker = '\n[tool result truncated locally]\n';
  const room = Math.max(0, limit - marker.length);
  const head = Math.ceil(room * .65);
  const tail = room - head;
  return {value:value.slice(0, head) + marker + (tail ? value.slice(-tail) : ''), changed:true};
}

function clipToolContent(content, limit) {
  if (typeof content === 'string') return clipText(content, limit);
  if (!Array.isArray(content)) return {value:content, changed:false};
  let changed = false;
  const value = content.map(part => {
    if (typeof part !== 'object' || part === null || part.type !== 'text') return part;
    const clipped = clipText(part.text || '', limit);
    changed ||= clipped.changed;
    return clipped.changed ? {...part, text:clipped.value} : part;
  });
  return {value, changed};
}

function atomicGroups(items, kind) {
  const ids = new Map();
  const results = new Map();
  const responseCalls = new Set(['function_call','custom_tool_call','tool_search_call','local_shell_call','mcp_call','computer_call']);
  const responseResults = new Set(['function_call_output','custom_tool_call_output','tool_search_output','local_shell_call_output','mcp_call_output','computer_call_output']);
  const isCall = item => kind === 'chat' ? item?.role === 'assistant' && Array.isArray(item.tool_calls) : responseCalls.has(item?.type);
  const isResult = item => kind === 'chat' ? item?.role === 'tool' : responseResults.has(item?.type);
  const callIds = item => kind === 'chat' ? (item.tool_calls || []).map(call => call?.id).filter(Boolean) : [item.call_id || item.id].filter(Boolean);
  const resultId = item => kind === 'chat' ? item.tool_call_id : item.call_id || item.id;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (isCall(item)) for (const id of callIds(item)) {
      if (ids.has(id)) return {groups:[items.map((_,index)=>[index])],safe:false};
      ids.set(id,i);
    }
    if (isResult(item)) {
      const id = resultId(item);
      if (!id || !ids.has(id) || results.has(id)) return {groups:[items.map((_,index)=>[index])],safe:false};
      results.set(id,i);
    }
  }
  for (const id of ids.keys()) if (!results.has(id)) return {groups:[items.map((_,index)=>[index])],safe:false};
  const ranges = [];
  for (const [id,start] of ids) ranges.push({start,end:results.get(id)});
  ranges.sort((a,b)=>a.start-b.start || a.end-b.end);
  const merged=[];
  for (const range of ranges) {
    const last=merged[merged.length-1];
    if (last && range.start<=last.end) last.end=Math.max(last.end,range.end);
    else merged.push({...range});
  }
  const groups=[];
  let index=0;
  for (const range of merged) {
    while(index<range.start)groups.push([index++]);
    const group=[];
    while(index<=range.end)group.push(index++);
    groups.push(group);
  }
  while(index<items.length)groups.push([index++]);
  return {groups,safe:true};
}

function groupsFor(messages) {
  return atomicGroups(messages,'chat').groups.map(indices=>indices.map(index=>messages[index]));
}

function clipGroup(group, kind, maxToolChars) {
  let changed = false;
  const value = group.map(item => {
    const toolResult = kind === 'chat' ? item?.role === 'tool' : ['function_call_output','custom_tool_call_output','tool_search_output','local_shell_call_output','mcp_call_output','computer_call_output'].includes(item?.type);
    if (!toolResult) return item;
    const key = kind === 'chat' ? 'content' : 'output';
    const clipped = clipToolContent(item[key], maxToolChars);
    changed ||= clipped.changed;
    return clipped.changed ? {...item,[key]:clipped.value} : item;
  });
  return {value,changed};
}

function trimGroups(items, kind, policy = {}, estimateWhole = estimateTokens) {
  const maxInputTokens = Number.isSafeInteger(policy.maxInputTokens) && policy.maxInputTokens > 0 ? policy.maxInputTokens : 0;
  const keepRecent = Number.isSafeInteger(policy.keepRecent) && policy.keepRecent >= 0 ? policy.keepRecent : 8;
  const maxToolChars = Number.isSafeInteger(policy.maxToolResultChars) && policy.maxToolResultChars > 0 ? policy.maxToolResultChars : 12000;
  const before = estimateWhole(items);
  if (!maxInputTokens || policy.mode === 'off' || before <= maxInputTokens) return {items,meta:{changed:false,safe:true,estimatedBefore:before,estimatedAfter:before,removedGroups:0,clippedResults:0}};
  const atomic=atomicGroups(items,kind);
  if (!atomic.safe) return {items,meta:{changed:false,safe:false,estimatedBefore:before,estimatedAfter:before,removedGroups:0,clippedResults:0,reason:'unpaired_tool_group'}};
  const clipped=atomic.groups.map(group=>clipGroup(group.map(index=>items[index]),kind,maxToolChars));
  let clippedResults=clipped.filter(group=>group.changed).length;
  let groups=clipped.map(group=>group.value);
  const keep=Math.min(keepRecent,groups.length);
  let start=Math.max(0,groups.length-keep);
  let selected=groups.slice(start);
  let flattened=selected.flat();
  while(estimateWhole(flattened)>maxInputTokens && selected.length>1){
    selected.shift();
    start++;
    flattened=selected.flat();
  }
  const after=estimateWhole(flattened);
  if(after>maxInputTokens)return {items,meta:{changed:false,safe:false,estimatedBefore:before,estimatedAfter:before,removedGroups:0,clippedResults,reason:'irreducible_recent_context'}};
  return {items:flattened,meta:{changed:true,safe:true,estimatedBefore:before,estimatedAfter:after,removedGroups:start,clippedResults}};
}

function trimChatInput(input, policy = {}) {
  if (!input || !Array.isArray(input.messages)) return {value:input,meta:null};
  const original=input.messages;
  const systems=original.filter(message=>message?.role==='system'||message?.role==='developer');
  const conversation=original.filter(message=>message?.role!=='system'&&message?.role!=='developer');
  const before=estimateTokens(original);
  const budget=Number.isSafeInteger(policy.maxInputTokens)&&policy.maxInputTokens>0?policy.maxInputTokens:0;
  if(!budget||policy.mode==='off'||before<=budget)return {value:input,meta:{changed:false,safe:true,estimatedBefore:before,estimatedAfter:before,removedGroups:0,clippedResults:0}};
  const result=trimGroups(conversation,'chat',policy,selected=>estimateTokens([...systems,...selected]));
  if(!result.meta.safe&&systems.length&&result.meta.reason==='irreducible_recent_context')result.meta.reason='system_context_exceeds_budget';
  const combined=[...systems,...result.items];
  return result.meta.changed?{value:{...input,messages:combined},meta:result.meta}:{value:input,meta:result.meta};
}

function trimResponsesInput(input, policy = {}) {
  if (!input || !Array.isArray(input.input)) return {value:input,meta:null};
  const items=input.input;
  const estimate=value=>estimateTokens({...(input.instructions==null?{}:{instructions:input.instructions}),input:value});
  const before=estimate(items);
  const budget=Number.isSafeInteger(policy.maxInputTokens)&&policy.maxInputTokens>0?policy.maxInputTokens:0;
  if(!budget||policy.mode==='off'||before<=budget)return {value:input,meta:{changed:false,safe:true,estimatedBefore:before,estimatedAfter:before,removedGroups:0,clippedResults:0}};
  const result=trimGroups(items,'responses',policy,estimate);
  if(result.meta.reason==='irreducible_recent_context'&&input.instructions!=null)result.meta.reason='instructions_exceed_budget';
  return result.meta.changed?{value:{...input,input:result.items},meta:result.meta}:{value:input,meta:result.meta};
}

module.exports={clipText,estimateTokens,groupsFor,trimChatInput,trimResponsesInput};