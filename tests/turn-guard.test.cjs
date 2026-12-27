'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { applyTurnGuard, toolPairsComplete } = require('../src/runtime/turn-guard');

function chatBody(turns, extra = {}) {
  const messages = [{role:'system',content:'Keep the task constraints.'}];
  for (let i = 0; i < turns; i++) {
    messages.push({role:'user',content:`User request ${i}`});
    messages.push({role:'assistant',content:`Assistant answer ${i}`});
    if (i === turns - 1) {
      messages.push({role:'assistant',tool_calls:[{id:'call-latest',type:'function',function:{name:'inspect',arguments:'{}'}}]});
      messages.push({role:'tool',tool_call_id:'call-latest',content:'latest tool result'});
    }
  }
  return {model:'model-a',messages,...extra};
}

function responseBody(turns) {
  const input = [{role:'system',content:'System instruction.'}];
  for (let i = 0; i < turns; i++) {
    input.push({role:'user',content:[{type:'input_text',text:`User request ${i} `.repeat(500)} ]});
    input.push({type:'message',role:'assistant',content:[{type:'output_text',text:`Assistant answer ${i} `.repeat(500)} ]});
    if (i === turns - 1) {
      input.push({type:'function_call',id:'call-last',call_id:'call-last',name:'inspect',arguments:'{}'});
      input.push({type:'function_call_output',call_id:'call-last',output:'latest tool result'});
    }
  }
  return {model:'model-a',input};
}

const baseConfig = {enabled:true,mode:'turns',maxTurns:20,keepRecentTurns:8,handoffKeepTurns:6,tokenBudget:10000,foldStep:2000,rotateTurns:15,callFoldEnabled:true,callFoldMaxTurns:20,callFoldKeepTurns:15,callTokenBudget:10000,maxDigestChars:3000};

test('turn strategy folds early whole turns and preserves system/latest tool-call groups',()=>{
  const original=chatBody(26);
  const result=applyTurnGuard({siteId:'s',turnGuard:baseConfig},'/chat/completions',original,{});
  assert.ok(result.folded>0);
  assert.ok(result.turns>20);
  assert.equal(result.body.messages[0].role,'system');
  assert.match(result.body.messages[1].content,/Earlier conversation was folded/);
  assert.equal(result.body.messages.at(-2).tool_calls[0].id,'call-latest');
  assert.equal(result.body.messages.at(-1).tool_call_id,'call-latest');
  assert.equal(original.messages.length,55);
});

test('turn guard folds a single long task at complete tool-cycle boundaries',()=>{
  const messages=[{role:'system',content:'system'}];
  for(let i=0;i<28;i++){
    messages.push({role:'user',content:i===0?'start task':`continue ${i}`});
    messages.push({role:'assistant',tool_calls:[{id:`call-${i}`,type:'function',function:{name:'step',arguments:'{}'}}]});
    messages.push({role:'tool',tool_call_id:`call-${i}`,content:`result ${i}`});
    messages.push({role:'assistant',content:`step complete ${i}`});
  }
  const body={model:'m',messages};
  const result=applyTurnGuard({siteId:'s',turnGuard:baseConfig},'/chat/completions',body,{});
  assert.ok(result.folded>0);
  assert.ok(result.body.messages.length<body.messages.length);
  assert.equal(toolPairsComplete(result.body.messages,'chat'),true);
  assert.equal(result.body.messages[0].role,'system');
});

test('handoff mode keeps a smaller recent window',()=>{
  const result=applyTurnGuard({siteId:'s',turnGuard:{...baseConfig,mode:'handoff'}},'/chat/completions',chatBody(26),{});
  assert.ok(result.folded>0);
  assert.ok(result.body.messages.length < chatBody(26).messages.length);
  assert.equal(result.body.messages.at(-1).tool_call_id,'call-latest');
});

test('token strategy only folds Responses and stays within estimated budget when safely possible',()=>{
  const result=applyTurnGuard({siteId:'s',turnGuard:{...baseConfig,mode:'tokens',tokenBudget:10000}},'/responses',responseBody(24),{});
  assert.ok(result.folded>0);
  assert.ok(result.turns>0);
  assert.ok(result.body.input.some(item=>item.type==='function_call'&&item.call_id==='call-last'));
  assert.ok(result.body.input.some(item=>item.type==='function_call_output'&&item.call_id==='call-last'));
  const untouched=chatBody(24);
  const chat=applyTurnGuard({siteId:'s',turnGuard:{...baseConfig,mode:'tokens',tokenBudget:1000}},'/chat/completions',untouched,{});
  assert.equal(chat.body,untouched);
});

test('token fold step controls how many old turns are removed per batch',()=>{
  const body=responseBody(12);
  const guard={...baseConfig,mode:'tokens',tokenBudget:12000,maxDigestChars:300,foldStep:1000};
  const result=applyTurnGuard({siteId:'s',turnGuard:guard},'/responses',body,{});
  assert.ok(result.folded>0);
  assert.ok(result.folded<12);
  assert.ok(result.body.input.length<body.input.length);
});

test('calls mode rotates at a configured assistant-turn boundary and preserves tool pairs',()=>{
  const original=chatBody(31,{prompt_cache_key:'session-root'});
  const route={siteId:'s',turnGuard:{...baseConfig,mode:'calls',rotateTurns:15,callFoldEnabled:false}};
  const result=applyTurnGuard(route,'/chat/completions',original,{});
  assert.equal(result.rotated,true);
  assert.match(result.body.prompt_cache_key,/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.equal(result.headers['thread-id'],result.body.prompt_cache_key);
  assert.equal(result.body.client_metadata.turn_guard_seed,'s|session-root');
  assert.equal(result.folded,0);
  const sameBucket=applyTurnGuard(route,'/chat/completions',result.body,result.headers);
  assert.equal(sameBucket.body.prompt_cache_key,result.body.prompt_cache_key);
  const nextBucketBody=chatBody(46,{prompt_cache_key:'session-root'});
  const nextBucket=applyTurnGuard(route,'/chat/completions',nextBucketBody,{});
  assert.notEqual(nextBucket.body.prompt_cache_key,result.body.prompt_cache_key);
});

test('calls mode folds old history at a rotation boundary while retaining a whole recent window',()=>{
  const route={siteId:'s',turnGuard:{...baseConfig,mode:'calls',rotateTurns:15,callFoldEnabled:true,callFoldMaxTurns:20,callFoldKeepTurns:15,callTokenBudget:300000}};
  const result=applyTurnGuard(route,'/responses',responseBody(46),{});
  assert.equal(result.rotated,true);
  assert.ok(result.folded>0);
  assert.ok(result.turns>=45);
  assert.equal(toolPairsComplete(result.body.input,'responses'),true);
  assert.ok(result.body.input.some(item=>item.type==='function_call'&&item.call_id==='call-last'));
  assert.ok(result.body.input.some(item=>item.type==='function_call_output'&&item.call_id==='call-last'));
});

test('calls mode does not rotate before first boundary or rewrite Anthropic session identifiers',()=>{
  const route={siteId:'s',turnGuard:{...baseConfig,mode:'calls',rotateTurns:15,callFoldEnabled:false}};
  const before=applyTurnGuard(route,'/chat/completions',chatBody(13,{prompt_cache_key:'session-root'}),{});
  assert.equal(before.rotated,false);
  const anthropicBody={model:'model-a',messages:chatBody(31).messages};
  const anthropic=applyTurnGuard(route,'/messages',anthropicBody,{});
  assert.equal(anthropic.rotated,false);
  assert.equal(anthropic.body.prompt_cache_key,undefined);
});

test('incomplete tool pairs fail closed without folding or rotation',()=>{
  const messages=[{role:'user',content:'start'}, {role:'assistant',tool_calls:[{id:'orphan',type:'function',function:{name:'x',arguments:'{}'}}]}];
  assert.equal(toolPairsComplete(messages,'chat'),false);
  const body={model:'m',messages};
  const result=applyTurnGuard({siteId:'s',turnGuard:{...baseConfig,mode:'calls'}},'/chat/completions',body,{});
  assert.equal(result.body,body);
  assert.equal(result.rotated,false);
});

test('disabled turn guard leaves request untouched',()=>{
  const body=chatBody(50);
  const result=applyTurnGuard({siteId:'s',turnGuard:{...baseConfig,enabled:false}},'/chat/completions',body,{});
  assert.equal(result.body,body);
  assert.equal(result.folded,0);
});
