'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  chatToAnthropic, anthropicToChat, anthropicToChatRequest, responsesToChatRequest,
  chatToAnthropicResponse, anthropicSseToChatEvents, chatSseToAnthropicEvents, anthropicHeaders
} = require('../src/runtime/protocols.js');

test('chatToAnthropic maps common request fields, system/developer and function tools', () => {
  const result = chatToAnthropic({
    model: 'claude-test', max_completion_tokens: 321, temperature: 0.2, top_p: 0.8,
    system: 'ignored top-level field',
    tools: [{ type: 'function', function: { name: 'lookup', description: 'Look up', parameters: { type: 'object', properties: { q: { type: 'string' } } } } }],
    tool_choice: { type: 'function', function: { name: 'lookup' } },
    messages: [
      { role: 'system', content: 'rules' },
      { role: 'developer', content: [{ type: 'text', text: 'more rules' }] },
      { role: 'user', content: 'find it' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } }] },
      { role: 'tool', tool_call_id: 'call-1', content: 'result' }
    ]
  });
  assert.equal(result.model, 'claude-test');
  assert.equal(result.max_tokens, 321);
  assert.equal(result.temperature, 0.2);
  assert.equal(result.top_p, 0.8);
  assert.deepEqual(result.system, [{ type: 'text', text: 'rules' }, { type: 'text', text: 'more rules' }]);
  assert.deepEqual(result.tools, [{ name: 'lookup', description: 'Look up', input_schema: { type: 'object', properties: { q: { type: 'string' } } } }]);
  assert.deepEqual(result.tool_choice, { type: 'tool', name: 'lookup' });
  assert.deepEqual(result.messages[0].content, [{ type: 'text', text: 'find it' }]);
  assert.deepEqual(result.messages[1].content, [{ type: 'tool_use', id: 'call-1', name: 'lookup', input: { q: 'x' } }]);
  assert.deepEqual(result.messages[2].content, [{ type: 'tool_result', tool_use_id: 'call-1', content: 'result' }]);
});

test('chatToAnthropic rejects unsupported structures rather than dropping them', () => {
  assert.throws(() => chatToAnthropic({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'x' } }] }] }), /unsupported/);
  assert.throws(() => chatToAnthropic({ messages: [{ role: 'assistant', tool_calls: [{ id: 'a', type: 'function', function: { name: 'f', arguments: '{' } }] }] }), /valid JSON/);
  assert.throws(() => chatToAnthropic({ messages: [{ role: 'function', content: 'x' }] }), /unsupported/);
});

test('anthropicToChatRequest maps system, text/images, tool blocks and choices', () => {
  const result = anthropicToChatRequest({
    model: 'claude-test', max_tokens: 100,
    system: [{ type: 'text', text: 'rules' }],
    tool_choice: { type: 'tool', name: 'lookup' },
    tools: [{ name: 'lookup', description: 'lookup', input_schema: { type: 'object' } }],
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image', source: { type: 'url', url: 'https://example.test/a.png' } }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AQI=' } }] },
      { role: 'assistant', content: [{ type: 'text', text: 'calling' }, { type: 'tool_use', id: 'c1', name: 'lookup', input: { q: 'x' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: [{ type: 'text', text: 'done' }, { type: 'image', source: { type: 'url', url: 'https://example.test/r.png' } }] }] }
    ]
  });
  assert.deepEqual(result.messages[0], { role: 'system', content: 'rules' });
  assert.deepEqual(result.messages[1].content, [
    { type: 'text', text: 'look' },
    { type: 'image_url', image_url: { url: 'https://example.test/a.png' } },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,AQI=' } }
  ]);
  assert.deepEqual(result.messages[2].tool_calls[0].function, { name: 'lookup', arguments: '{"q":"x"}' });
  assert.deepEqual(result.messages[3], { role: 'tool', tool_call_id: 'c1', content: [{ type: 'text', text: 'done' }, { type: 'image_url', image_url: { url: 'https://example.test/r.png' } }] });
  assert.deepEqual(result.tool_choice, { type: 'function', function: { name: 'lookup' } });
  assert.throws(() => anthropicToChatRequest({ messages: [] }), /max_tokens is required/);
  assert.throws(() => anthropicToChatRequest({ max_tokens: 1, messages: [{ role: 'user', content: [{ type: 'document' }] }] }), /unsupported/);
});

test('responsesToChatRequest maps instructions, multimodal input and function calls', () => {
  const result = responsesToChatRequest({
    model: 'gpt-test', instructions: 'be brief', max_output_tokens: 50,
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'see' }, { type: 'input_image', image_url: 'data:image/png;base64,AQI=', detail: 'high' }] },
      { type: 'function_call', call_id: 'call-1', name: 'lookup', arguments: '{"q":"x"}' },
      { type: 'function_call_output', call_id: 'call-1', output: { answer: 'ok' } }
    ],
    tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object' } }],
    tool_choice: { type: 'function', name: 'lookup' }
  });
  assert.deepEqual(result.messages[0], { role: 'system', content: 'be brief' });
  assert.deepEqual(result.messages[1].content[1], { type: 'image_url', image_url: { url: 'data:image/png;base64,AQI=', detail: 'high' } });
  assert.equal(result.messages[2].tool_calls[0].id, 'call-1');
  assert.deepEqual(result.messages[3], { role: 'tool', tool_call_id: 'call-1', content: '{"answer":"ok"}' });
  assert.equal(result.max_tokens, 50);
  assert.deepEqual(result.tool_choice, { type: 'function', function: { name: 'lookup' } });
  assert.throws(() => responsesToChatRequest({ input: [{ type: 'unknown' }] }), /unsupported/);
  assert.throws(() => responsesToChatRequest({ input: [{ type: 'message', role: 'user', content: [{ type: 'input_file' }] }] }), /unsupported/);
});

test('anthropicToChat converts text, tool use, usage and stop reason', () => {
  const result = anthropicToChat({ id: 'msg-1', model: 'claude-test', content: [
    { type: 'text', text: 'hello ' }, { type: 'text', text: 'world' },
    { type: 'tool_use', id: 'tool-1', name: 'lookup', input: { q: 'x' } }
  ], stop_reason: 'tool_use', usage: { input_tokens: 10, output_tokens: 4 } }, 'requested-model');
  assert.equal(result.object, 'chat.completion');
  assert.equal(result.model, 'requested-model');
  assert.equal(result.choices[0].message.content, 'hello world');
  assert.deepEqual(result.choices[0].message.tool_calls, [{ id: 'tool-1', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } }]);
  assert.equal(result.choices[0].finish_reason, 'tool_calls');
  assert.deepEqual(result.usage, { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 });
});

test('chatToAnthropicResponse converts completion text, tool calls, usage and finish reason', () => {
  const result = chatToAnthropicResponse({ id: 'chat-1', model: 'claude-test', choices: [{ finish_reason: 'tool_calls', message: {
    role: 'assistant', content: 'using tool', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } }]
  } }], usage: { prompt_tokens: 9, completion_tokens: 3 } }, 'model-override');
  assert.equal(result.type, 'message');
  assert.equal(result.model, 'model-override');
  assert.deepEqual(result.content, [{ type: 'text', text: 'using tool' }, { type: 'tool_use', id: 'c1', name: 'lookup', input: { q: 'x' } }]);
  assert.equal(result.stop_reason, 'tool_use');
  assert.deepEqual(result.usage, { input_tokens: 9, output_tokens: 3 });
  assert.throws(() => chatToAnthropicResponse({ choices: [] }), /requires choices/);
});

test('OpenAI SSE converts text and tool blocks to Anthropic events', () => {
  const stream = chatSseToAnthropicEvents();
  const start = stream.handle({ id: 'chat-1', model: 'claude-test', choices: [{ delta: { role: 'assistant' } }] });
  assert.match(start, /event: message_start\ndata:/);
  const text = stream.handle({ id: 'chat-1', model: 'claude-test', choices: [{ delta: { content: 'hello' } }] });
  assert.match(text, /content_block_start/);
  assert.match(text, /text_delta/);
  const tool = stream.handle({ id: 'chat-1', model: 'claude-test', choices: [{ delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'lookup', arguments: '{"q":' } }] } }] });
  assert.match(tool, /"type":"tool_use"/);
  assert.match(tool, /"type":"input_json_delta"/);
  const more = stream.handle({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"x"}' } }] } }] });
  assert.match(more, /input_json_delta/);
  const done = stream.handle({ choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 4, completion_tokens: 3 } });
  assert.match(done, /message_delta/);
  assert.match(done, /tool_use/);
  const final = stream.finish();
  assert.match(final, /content_block_stop/);
  assert.match(final, /message_stop/);
  assert.throws(() => stream.handle({ choices: [{ delta: { content: 'late' } }] }), /after message_stop/);
});

test('Anthropic SSE emits text and multiple tool blocks as OpenAI chunks', () => {
  const stream = anthropicSseToChatEvents();
  const first = stream.handle({ type: 'message_start', message: { id: 'msg-stream', model: 'claude-test', usage: { input_tokens: 5 } } });
  assert.match(first, /"role":"assistant"/);
  const text = stream.handle({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }) +
    stream.handle({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' } });
  assert.match(text, /"content":"hello"/);
  let tools = stream.handle({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 't1', name: 'one', input: {} } });
  tools += stream.handle({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"a":' } });
  tools += stream.handle({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '1}' } });
  tools += stream.handle({ type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 't2', name: 'two', input: {} } });
  assert.match(tools, /"index":0,"id":"t1"/);
  assert.match(tools, /"index":1,"id":"t2"/);
  assert.equal(stream.state.blocks.get(1).arguments, '{"a":1}');
  assert.match(stream.handle({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 7 } }), /"finish_reason":"tool_calls"/);
  assert.equal(stream.handle({ type: 'message_stop' }), 'data: [DONE]\n\n');
});

test('Anthropic SSE keeps cumulative split usage totals current and emits one final chat finish', () => {
  const stream = anthropicSseToChatEvents();
  stream.handle({ type: 'message_start', message: { id: 'msg-1', model: 'm', usage: { input_tokens: 11 } } });
  const first = stream.handle({ type: 'message_delta', delta: { stop_reason: null }, usage: { output_tokens: 3 } });
  const second = stream.handle({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 7 } });
  const firstChunk = JSON.parse(first.slice(6));
  const secondChunk = JSON.parse(second.slice(6));
  assert.deepEqual(firstChunk.usage, { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 });
  assert.equal(firstChunk.choices[0].finish_reason, null);
  assert.deepEqual(secondChunk.usage, { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 });
  assert.equal(secondChunk.choices[0].finish_reason, 'stop');
  const done = stream.handle({ type: 'message_stop' });
  assert.equal(done, 'data: [DONE]\n\n');
  assert.equal(done.match(/data: \[DONE\]/g).length, 1);
  assert.throws(() => stream.handle({ type: 'message_stop' }), /message_stop/);
});

test('Anthropic SSE errors are explicit and headers are standard protocol headers', () => {
  const stream = anthropicSseToChatEvents();
  assert.throws(() => stream.handle({ type: 'error', error: { message: 'upstream broke' } }), /upstream broke/);
  assert.equal(stream.state.failed, true);
  assert.deepEqual(anthropicHeaders({ apiKey: 'key', stream: true }), {
    'anthropic-version': '2023-06-01', 'content-type': 'application/json', accept: 'text/event-stream', 'x-api-key': 'key'
  });
});
