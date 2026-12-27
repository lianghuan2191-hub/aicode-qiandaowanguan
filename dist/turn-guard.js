'use strict';

const crypto = require('node:crypto');

const MODEL_TYPES = new Set(['reasoning','function_call','custom_tool_call','web_search_call','tool_search_call','local_shell_call','image_generation_call','mcp_call','computer_call','code_interpreter_call','file_search_call']);
const CALL_TYPES = new Set(['function_call','custom_tool_call','tool_search_call','local_shell_call','mcp_call','computer_call']);
const OUTPUT_TYPES = new Set(['function_call_output','custom_tool_call_output','tool_search_output','local_shell_call_output','mcp_call_output','computer_call_output']);
const UUID_V7 = /^([0-9a-f]{8})-([0-9a-f]{4})-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function extractText(value, limit = 1200) {
  if (typeof value === 'string') return value.slice(0, limit);
  if (!Array.isArray(value)) return '';
  const parts = [];
  for (const item of value) {
    if (typeof item === 'string') parts.push(item);
    else if (isRecord(item)) {
      if (typeof item.text === 'string') parts.push(item.text);
      else if (typeof item.content === 'string') parts.push(item.content);
      else if (item.type === 'tool_use' && typeof item.name === 'string') parts.push(`[tool ${item.name}]`);
      if (parts.join('\n').length >= limit) break;
    }
  }
  return parts.join('\n').slice(0, limit);
}

function estimateTokens(value, key = '') {
  if (typeof value === 'string') {
    if (value.startsWith('data:image/')) return 2048;
    if (value.startsWith('data:application/')) return 512;
    return Math.ceil(Buffer.byteLength(value, 'utf8') / 4);
  }
  if (value == null || typeof value !== 'object') return 1;
  if (Array.isArray(value)) return 2 + value.reduce((sum, item) => sum + estimateTokens(item), 0);
  let total = 2;
  for (const [name, child] of Object.entries(value)) {
    if (name === 'client_metadata') continue;
    total += 3 + Math.ceil(Buffer.byteLength(name, 'utf8') / 4) + estimateTokens(child, name);
  }
  return total;
}

function isAnthropicToolResult(message) {
  return message?.role === 'user' && Array.isArray(message.content) && message.content.some(item => item?.type === 'tool_result');
}

function isResponseModelItem(item) {
  return item?.role === 'assistant' || MODEL_TYPES.has(item?.type);
}

function isResponseUserItem(item) {
  return item?.role === 'user' && item.type !== 'function_call_output';
}

function isResponseToolResult(item) {
  return OUTPUT_TYPES.has(item?.type);
}

function conversationGroups(items, protocol) {
  const prefix = [];
  const groups = [];
  let current = [];
  let pendingCalls = new Set();
  let modelBlock = false;
  const flush = () => {
    if (current.length) groups.push(current);
    current = [];
    pendingCalls = new Set();
    modelBlock = false;
  };
  for (const item of items) {
    if (item?.role === 'system' || item?.role === 'developer') {
      prefix.push(item);
      continue;
    }
    if (protocol === 'responses') {
      if (isResponseUserItem(item)) {
        if (modelBlock && !pendingCalls.size) flush();
        current.push(item);
        continue;
      }
      if (isResponseModelItem(item)) {
        current.push(item);
        modelBlock = true;
        if (CALL_TYPES.has(item.type)) pendingCalls.add(item.call_id || item.id);
        continue;
      }
      if (OUTPUT_TYPES.has(item?.type)) {
        current.push(item);
        pendingCalls.delete(item.call_id || item.id);
        continue;
      }
      current.push(item);
      continue;
    }
    const normalUser = item?.role === 'user' && (protocol !== 'anthropic' || !isAnthropicToolResult(item));
    if (normalUser) {
      if (modelBlock && !pendingCalls.size) flush();
      current.push(item);
      continue;
    }
    if (item?.role === 'assistant') {
      current.push(item);
      modelBlock = true;
      const calls = Array.isArray(item.tool_calls) ? item.tool_calls : [];
      if (protocol === 'anthropic') {
        for (const block of Array.isArray(item.content) ? item.content : []) if (block?.type === 'tool_use') pendingCalls.add(block.id);
      } else for (const call of calls) pendingCalls.add(call?.id);
      continue;
    }
    if (item?.role === 'tool' || item?.role === 'function' || protocol === 'anthropic' && isAnthropicToolResult(item)) {
      current.push(item);
      if (protocol === 'anthropic') {
        for (const block of Array.isArray(item.content) ? item.content : []) if (block?.type === 'tool_result') pendingCalls.delete(block.tool_use_id);
      } else pendingCalls.delete(item.tool_call_id || item.name);
      continue;
    }
    current.push(item);
  }
  if (current.length) groups.push(current);
  return {prefix, groups};
}

function toolPairsComplete(items, protocol) {
  const calls = new Set();
  const results = new Set();
  const add = (set, id) => {
    if (typeof id !== 'string' || !id || set.has(id)) return false;
    set.add(id);
    return true;
  };
  for (const item of items) {
    if (protocol === 'responses') {
      if (CALL_TYPES.has(item?.type) && !add(calls, item.call_id || item.id)) return false;
      if (OUTPUT_TYPES.has(item?.type) && !add(results, item.call_id || item.id)) return false;
    } else if (protocol === 'anthropic') {
      for (const block of Array.isArray(item?.content) ? item.content : []) {
        if (block?.type === 'tool_use' && !add(calls, block.id)) return false;
        if (block?.type === 'tool_result' && !add(results, block.tool_use_id)) return false;
      }
    } else {
      if (item?.role === 'assistant') for (const call of item.tool_calls || []) {
        if (!add(calls, call?.id)) return false;
      }
      if (item?.role === 'tool' && !add(results, item.tool_call_id)) return false;
      if (item?.role === 'function' && !add(results, item.name)) return false;
    }
  }
  if (calls.size !== results.size) return false;
  for (const id of calls) if (!results.has(id)) return false;
  for (const id of results) if (!calls.has(id)) return false;
  return true;
}

function groupTurns(group, protocol) {
  if (protocol === 'responses') {
    let turns = 0;
    let inResponse = false;
    for (const item of group) {
      const modelItem = isResponseModelItem(item);
      if (modelItem && !inResponse) turns++;
      inResponse = modelItem;
    }
    return turns;
  }
  return group.reduce((count, item) => count + (item?.role === 'assistant' ? 1 : 0), 0);
}

function digestGroups(groups, count, maxChars) {
  const userLines = [];
  const resultLines = [];
  const assistantLines = [];
  for (const group of groups.slice(0, count)) {
    for (const item of group) {
      if (item?.role === 'user') {
        const text = extractText(item.content, 1000);
        if (text && !isAnthropicToolResult(item)) userLines.push(text);
        else if (isAnthropicToolResult(item)) resultLines.push(extractText(item.content, 500));
      } else if (item?.role === 'tool' || isResponseToolResult(item)) {
        resultLines.push(extractText(item.content ?? item.output, 500));
      } else if (item?.role === 'assistant') {
        const text = extractText(item.content, 800);
        if (text) assistantLines.push(text);
        for (const call of item.tool_calls || []) {
          if (call?.function?.name) resultLines.push(`[tool ${call.function.name}]`);
        }
      } else if (item?.type === 'function_call') {
        assistantLines.push(`[tool ${item.name || 'function'}]`);
      } else if (item?.type === 'message') {
        const text = extractText(item.content, 800);
        if (text) assistantLines.push(text);
      } else if (item?.type === 'tool_use') {
        resultLines.push(`[tool ${item.name || 'function'}]`);
      }
    }
  }
  const sections = ['Earlier conversation was folded to stay within the provider session limit. Continue the current task using this handoff summary.'];
  if (userLines.length) sections.push(`User requests:\n${userLines.slice(-20).map((line, index) => `${index + 1}. ${line}`).join('\n')}`);
  if (assistantLines.length) sections.push(`Progress and decisions:\n${assistantLines.slice(-12).map(line => `- ${line}`).join('\n')}`);
  if (resultLines.length) sections.push(`Tool activity:\n${resultLines.slice(-12).map(line => `- ${line}`).join('\n')}`);
  const value = sections.join('\n\n');
  return value.length > maxChars ? `${value.slice(0, Math.max(0, maxChars - 4))} ...` : value;
}

function assembleFolded(body, protocol, prefix, groups, cutCount, maxDigestChars) {
  const digest = digestGroups(groups, cutCount, maxDigestChars);
  const tail = groups.slice(cutCount).flat();
  if (protocol === 'responses') {
    return {...body,input:[...prefix,{type:'message',role:'user',content:[{type:'input_text',text:digest}]},...tail]};
  }
  if (protocol === 'anthropic') {
    const firstUser = tail.findIndex(item => item?.role === 'user');
    if (firstUser >= 0) {
      const message = tail[firstUser];
      const content = Array.isArray(message.content) ? message.content.slice() : [{type:'text',text:String(message.content || '')}];
      content.unshift({type:'text',text:digest});
      tail[firstUser] = {...message,content};
      return {...body,messages:[...tail]};
    }
    return {...body,messages:[{role:'user',content:[{type:'text',text:digest}]},...tail]};
  }
  return {...body,messages:[...prefix,{role:'user',content:digest},...tail]};
}

function countTurns(groups, protocol) {
  return groups.reduce((total, group) => total + groupTurns(group, protocol), 0);
}

function cutForTurnLimit(groups, protocol, limit, keepRecent) {
  const total = countTurns(groups, protocol);
  if (total <= limit) return 0;
  const wanted = Math.max(1, total - keepRecent);
  let removed = 0;
  let cut = 0;
  while (cut < groups.length - 1 && removed < wanted) {
    removed += groupTurns(groups[cut], protocol);
    cut++;
  }
  return removed > 0 ? cut : 0;
}

function cutForTokenBudget(body, protocol, prefix, groups, budget, foldStep, maxDigestChars = 12000, minimumKeptTurns = 1) {
  if (estimateTokens(body) <= budget) return 0;
  const totalTurns = countTurns(groups,protocol);
  const step = Math.max(1,foldStep);
  let selected = 0;
  let stepStartEstimate = estimateTokens(body);
  let removedTurns = 0;
  for (let cut = 1; cut < groups.length; cut++) {
    removedTurns += groupTurns(groups[cut - 1],protocol);
    if (totalTurns - removedTurns < minimumKeptTurns) break;
    const candidate = assembleFolded(body,protocol,prefix,groups,cut,maxDigestChars);
    const estimate = estimateTokens(candidate);
    selected=cut;
    if (estimate <= budget) return cut;
    if (stepStartEstimate - estimate >= step) return cut;
    if (estimate < stepStartEstimate) stepStartEstimate=estimate;
  }
  return selected;
}

function stableSeed(body, headers, route) {
  const metadata = isRecord(body.client_metadata) ? body.client_metadata : {};
  const turnMetadata = (() => {
    try { const value = JSON.parse(metadata['x-codex-turn-metadata'] || headers['x-codex-turn-metadata'] || '{}'); return isRecord(value) ? value : {}; }
    catch { return {}; }
  })();
  const guardedSeed = metadata.turn_guard_seed || turnMetadata.turn_guard_seed;
  if (typeof guardedSeed === 'string' && guardedSeed.trim()) return guardedSeed.trim();
  const supplied = body.prompt_cache_key || metadata.thread_id || metadata.session_id || turnMetadata.thread_id || turnMetadata.session_id ||
    headers['thread-id'] || headers['session-id'] || headers['x-codex-session-id'] || headers['x-client-request-id'];
  if (typeof supplied === 'string' && supplied.trim()) return `${route.siteId || ''}|${supplied.trim()}`;
  const firstUser = Array.isArray(body.messages)
    ? body.messages.find(item => item?.role === 'user')
    : Array.isArray(body.input) ? body.input.find(item => item?.role === 'user') : null;
  const text = extractText(firstUser?.content, 2000) || (typeof body.input === 'string' ? body.input.slice(0, 2000) : '');
  return `${route.siteId || ''}|${body.model || ''}|${text}`;
}

function hashHex(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function baseTimestamp(seed) {
  const match = UUID_V7.exec(String(seed));
  if (match) return Number.parseInt(match[1] + match[2], 16);
  const digest = hashHex(`${seed}|timestamp`).slice(0,12);
  const start = Date.UTC(2020,0,1);
  const span = Date.UTC(2100,0,1) - start;
  return start + Number.parseInt(digest,16) % span;
}

function uuidV7(seed, bucket, timestamp) {
  const hex = hashHex(`${seed}|${bucket}`);
  const ms = Math.max(0, Math.floor(timestamp + bucket * 1000)).toString(16).slice(-12).padStart(12, '0');
  const variant = (8 + (Number.parseInt(hex[4], 16) & 3)).toString(16);
  return `${ms.slice(0,8)}-${ms.slice(8)}-7${hex.slice(0,3)}-${variant}${hex.slice(5,8)}-${hex.slice(8,20)}`;
}

function rotatedHeaders(id) {
  const turn = JSON.stringify({session_id:id,thread_id:id,window_id:`${id}:0`});
  return {
    'session-id':id,
    'thread-id':id,
    'x-codex-session-id':id,
    'x-client-request-id':id,
    'x-codex-window-id':`${id}:0`,
    'x-codex-turn-metadata':turn
  };
}

function rotateBody(body, id, rootSeed) {
  const current = isRecord(body.client_metadata) ? body.client_metadata : {};
  const next = {...body,prompt_cache_key:id};
  let turn = {};
  try { const parsed = JSON.parse(current['x-codex-turn-metadata'] || '{}'); if (isRecord(parsed)) turn = parsed; } catch {}
  next.client_metadata = {
    ...current,
    session_id:id,
    thread_id:id,
    turn_guard_seed:rootSeed,
    ...(Object.hasOwn(current,'conversation_id') ? {conversation_id:id} : {}),
    ...(Object.hasOwn(current,'window_id') ? {window_id:`${id}:0`} : {}),
    'x-codex-turn-metadata':JSON.stringify({...turn,session_id:id,thread_id:id,window_id:`${id}:0`})
  };
  return next;
}

function foldPlan(body, protocol, config, alignedCalls = false) {
  const items = protocol === 'responses' ? body.input : body.messages;
  if (!Array.isArray(items) || !toolPairsComplete(items,protocol)) return {body,folded:0,turns:0};
  const {prefix,groups} = conversationGroups(items,protocol);
  const total = countTurns(groups,protocol);
  if (groups.length < 2 || total < 2) return {body,folded:0,turns:total};
  let cut = 0;
  if (alignedCalls) {
    if (config.callFoldEnabled) {
      const bucket = Math.floor(total / config.rotateTurns);
      const bucketEndTurn = (bucket + 1) * config.rotateTurns - 1;
      if (bucket > 0 && total > config.callFoldMaxTurns && bucketEndTurn > config.callFoldMaxTurns) {
        const wanted = Math.max(0,bucket * config.rotateTurns - config.callFoldKeepTurns);
        let removed = 0;
        while (cut < groups.length - 1 && removed < wanted && total - removed - groupTurns(groups[cut],protocol) >= 15) {
          removed += groupTurns(groups[cut],protocol);
          cut++;
        }
      }
      const budgetCut = cutForTokenBudget(body,protocol,prefix,groups,config.callTokenBudget,config.foldStep,config.maxDigestChars,15);
      cut = Math.max(cut,budgetCut);
    }
  } else if (config.mode === 'tokens') {
    cut = cutForTokenBudget(body,protocol,prefix,groups,config.tokenBudget,config.foldStep,config.maxDigestChars);
  } else {
    const keep = config.mode === 'handoff' ? config.handoffKeepTurns : config.keepRecentTurns;
    cut = cutForTurnLimit(groups,protocol,config.maxTurns,keep);
  }
  if (!cut) return {body,folded:0,turns:total};
  return {body:assembleFolded(body,protocol,prefix,groups,cut,config.maxDigestChars),folded:groups.slice(0,cut).reduce((sum,group)=>sum+groupTurns(group,protocol),0),turns:total};
}

function applyTurnGuard(route, endpoint, body, requestHeaders = {}) {
  const config = route?.turnGuard;
  if (!config?.enabled || !body || typeof body !== 'object') return {body,headers:{},folded:0,turns:0,rotated:false};
  const protocol = endpoint === '/responses' ? 'responses' : endpoint === '/messages' ? 'anthropic' : 'chat';
  if (config.mode === 'calls' && protocol === 'anthropic' || config.mode === 'tokens' && protocol !== 'responses') return {body,headers:{},folded:0,turns:0,rotated:false};
  let next = body;
  let folded = 0;
  let turns = 0;
  let rotated = false;
  let headers = {};
  if (config.mode === 'calls') {
    if (protocol !== 'anthropic') {
      const seed = stableSeed(body,requestHeaders,route);
      const plan = foldPlan(body,protocol,config,true);
      next = plan.body;
      folded = plan.folded;
      turns = plan.turns;
      const bucket = Math.floor(turns / config.rotateTurns);
      if (bucket > 0) {
        const id = uuidV7(seed,bucket,baseTimestamp(seed));
        next = rotateBody(next,id,seed);
        headers = rotatedHeaders(id);
        rotated = true;
      }
    } else {
      const plan = foldPlan(body,protocol,config,true);
      next = plan.body;
      folded = plan.folded;
      turns = plan.turns;
    }
  } else {
    const plan = foldPlan(next,protocol,config,false);
    next = plan.body;
    folded = plan.folded;
    turns = plan.turns;
  }
  return {body:next,headers,folded,turns,rotated};
}

module.exports = {applyTurnGuard,estimateTokens,toolPairsComplete};
