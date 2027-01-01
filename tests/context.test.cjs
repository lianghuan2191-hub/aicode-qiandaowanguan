'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {groupsFor, trimChatInput, trimResponsesInput} = require('../src/runtime/context');

test('tool calls and their results remain an atomic group',()=>{
  const messages=[
    {role:'user',content:'old'},
    {role:'assistant',content:null,tool_calls:[{id:'call-1',type:'function',function:{name:'read',arguments:'{}'}}]},
    {role:'tool',tool_call_id:'call-1',content:'old result'},
    {role:'user',content:'latest'}
  ];
  const groups=groupsFor(messages);
  assert.equal(groups.length,3);
  const trimmed=trimChatInput({messages},{mode:'safe',maxInputTokens:20,keepRecent:2,maxToolResultChars:100});
  assert.ok(trimmed.meta.changed);
  const output=trimmed.value.messages;
  const callIndex=output.findIndex(item=>item.role==='assistant'&&item.tool_calls);
  if(callIndex>=0)assert.equal(output[callIndex+1].tool_call_id,'call-1');
});

test('oversized tool result is deterministically clipped with a marker',()=>{
  const result=trimChatInput({messages:[{role:'user',content:'q'},{role:'assistant',content:null,tool_calls:[{id:'x',type:'function',function:{name:'read',arguments:'{}'}}]},{role:'tool',tool_call_id:'x',content:'x'.repeat(500)},{role:'user',content:'latest'}]}, {mode:'safe',maxInputTokens:100,keepRecent:2,maxToolResultChars:80});
  assert.equal(result.meta.safe,true);
  const tool=result.value.messages.find(item=>item.role==='tool');
  assert.match(tool.content,/tool result truncated locally/);
  assert.ok(result.meta.clippedResults>0);
  assert.ok(result.meta.estimatedAfter <= result.meta.estimatedBefore);
});

test('Responses custom tool calls and outputs remain an atomic group',()=>{
  const input={input:[
    {type:'message',role:'user',content:'old'},
    {type:'custom_tool_call',call_id:'custom-1',name:'run',input:{command:'x'}},
    {type:'custom_tool_call_output',call_id:'custom-1',output:'result'},
    {type:'message',role:'user',content:'latest'}
  ]};
  const result=trimResponsesInput(input,{mode:'safe',maxInputTokens:80,keepRecent:2});
  assert.equal(result.meta.safe,true);
  const callIndex=result.value.input.findIndex(item=>item.type==='custom_tool_call');
  const resultIndex=result.value.input.findIndex(item=>item.type==='custom_tool_call_output');
  assert.equal(callIndex>=0,resultIndex>=0);
  if(callIndex>=0)assert.equal(result.value.input[resultIndex].call_id,'custom-1');
});

test('chat budget includes protected system and developer messages',()=>{
  const input={messages:[
    {role:'system',content:'s'.repeat(1200)},
    {role:'developer',content:'d'.repeat(1200)},
    {role:'user',content:'old'.repeat(240)},
    {role:'user',content:'latest'}
  ]};
  const result=trimChatInput(input,{mode:'safe',maxInputTokens:150,keepRecent:1});
  assert.equal(result.meta.safe,false);
  assert.equal(result.meta.reason,'system_context_exceeds_budget');
  assert.equal(result.value,input);
});

test('Responses budget includes instructions while preserving them',()=>{
  const input={instructions:'i'.repeat(1200),input:[{type:'message',role:'user',content:'x'.repeat(600)},{type:'message',role:'user',content:'latest'}]};
  const result=trimResponsesInput(input,{mode:'safe',maxInputTokens:80,keepRecent:1});
  assert.equal(result.meta.safe,false);
  assert.equal(result.meta.reason,'instructions_exceed_budget');
  assert.equal(result.value,input);
});

test('oversized protected prefix still trims conversation when it fits with recent input',()=>{
  const input={messages:[{role:'system',content:'s'.repeat(120)},{role:'user',content:'old'.repeat(300)},{role:'user',content:'latest'}]};
  const result=trimChatInput(input,{mode:'safe',maxInputTokens:100,keepRecent:2});
  assert.equal(result.meta.safe,true);
  assert.ok(result.meta.changed);
  assert.ok(result.meta.estimatedAfter<=100);
  assert.equal(result.value.messages[0].role,'system');
  assert.equal(result.value.messages.at(-1).content,'latest');
});

test('context trimming is disabled by default and preserves original object',()=>{
  const input={messages:[{role:'user',content:'x'.repeat(1000)}]};
  const result=trimChatInput(input);
  assert.equal(result.meta.changed,false);
  assert.equal(result.value,input);
});

test('responses input keeps message item shape after safe trimming',()=>{
  const result=trimResponsesInput({input:[{type:'message',role:'user',content:'old'},{type:'message',role:'user',content:'new'}]}, {mode:'safe',maxInputTokens:30,keepRecent:1});
  assert.ok(Array.isArray(result.value.input));
  assert.equal(result.value.input.at(-1).type,'message');
});
