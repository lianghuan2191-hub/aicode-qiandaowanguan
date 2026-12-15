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
