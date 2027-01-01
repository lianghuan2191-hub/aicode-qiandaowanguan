'use strict';

function protocolError(message) {
  return new TypeError(`Protocol conversion error: ${message}`);
}

function requireObject(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw protocolError(`${label} must be an object`);
}

function messageContentToText(content, label) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) throw protocolError(`${label} content must be a string or text-part array`);
  return content.map((part, index) => {
    if (!part || typeof part !== 'object' || part.type !== 'text' || typeof part.text !== 'string') {
      throw protocolError(`${label} content part ${index} is unsupported`);
    }
    return part.text;
  }).join('');
}

function normalizeToolArguments(value, label) {
  if (value === undefined || value === null || value === '') return {};
  let parsed = value;
  if (typeof value === 'string') {
    try { parsed = JSON.parse(value); } catch { throw protocolError(`${label} arguments are not valid JSON`); }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw protocolError(`${label} arguments must be a JSON object`);
  return parsed;
}

function anthropicImageToChat(block, label) {
  const source = block?.source;
  if (!source || typeof source !== 'object') throw protocolError(`${label} image requires source`);
  if (source.type === 'url' && typeof source.url === 'string') {
    return { type: 'image_url', image_url: { url: source.url } };
  }
  if (source.type === 'base64' && typeof source.media_type === 'string' && typeof source.data === 'string') {
    return { type: 'image_url', image_url: { url: `data:${source.media_type};base64,${source.data}` } };
  }
  throw protocolError(`${label} image source must be a URL or base64 source`);
}

function anthropicContentToChat(content, label, options = {}) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) throw protocolError(`${label} content must be a string or block array`);
  const parts = [];
  for (let i = 0; i < content.length; i++) {
    const block = content[i];
    const partLabel = `${label}[${i}]`;
    if (block?.type === 'text' && typeof block.text === 'string') parts.push({ type: 'text', text: block.text });
    else if (block?.type === 'image') parts.push(anthropicImageToChat(block, partLabel));
    else if (options.toolResult && block?.type === 'tool_result') {
      if (block.content !== undefined) parts.push(...contentPartsForToolResult(block.content, partLabel));
      else parts.push({ type: 'text', text: '' });
    } else throw protocolError(`${partLabel} block type "${block?.type}" is unsupported`);
  }
  return parts;
}

function contentPartsForToolResult(content, label) {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  if (!Array.isArray(content)) throw protocolError(`${label} tool_result content must be text or block array`);
  return content.map((block, index) => {
    if (block?.type === 'text' && typeof block.text === 'string') return { type: 'text', text: block.text };
    if (block?.type === 'image') return anthropicImageToChat(block, `${label}[${index}]`);
    throw protocolError(`${label}[${index}] tool_result block type "${block?.type}" is unsupported`);
  });
}

function anthropicSystemToChat(system) {
  if (system === undefined) return undefined;
  const content = anthropicContentToChat(system, 'system');
  if (Array.isArray(content) && content.some(part => part.type !== 'text')) throw protocolError('system supports text blocks only');
  return { role: 'system', content: Array.isArray(content) ? content.map(part => part.text).join('') : content };
}

function anthropicToolChoiceToChat(choice) {
  if (choice === undefined) return undefined;
  if (typeof choice === 'string') {
    if (choice === 'none' || choice === 'auto' || choice === 'required') return choice;
    if (choice === 'any') return 'required';
  }
  if (choice && typeof choice === 'object') {
    if (choice.type === 'none') return 'none';
    if (choice.type === 'auto') return 'auto';
    if (choice.type === 'any') return 'required';
    if (choice.type === 'tool' && typeof choice.name === 'string') return { type: 'function', function: { name: choice.name } };
  }
  throw protocolError('Anthropic tool_choice has an unsupported structure');
}

function anthropicToChatRequest(value) {
  requireObject(value, 'Anthropic Messages request');
  if (!Number.isSafeInteger(value.max_tokens) || value.max_tokens <= 0) throw protocolError('max_tokens is required and must be a positive integer');
  if (!Array.isArray(value.messages)) throw protocolError('Anthropic messages must be an array');
  const result = { model: value.model, max_tokens: value.max_tokens, messages: [] };
  for (const key of ['temperature', 'top_p', 'stream', 'stop_sequences', 'metadata']) {
    if (value[key] !== undefined) result[key === 'stop_sequences' ? 'stop' : key] = value[key];
  }
  const system = anthropicSystemToChat(value.system);
  if (system) result.messages.push(system);
  for (let i = 0; i < value.messages.length; i++) {
    const msg = value.messages[i];
    requireObject(msg, `Anthropic messages[${i}]`);
    if (msg.role !== 'user' && msg.role !== 'assistant') throw protocolError(`Anthropic messages[${i}] role "${msg.role}" is unsupported`);
    const blocks = Array.isArray(msg.content) ? msg.content : [{ type: 'text', text: msg.content }];
    const toolCalls = [];
    const regular = [];
    for (let j = 0; j < blocks.length; j++) {
      const block = blocks[j];
      if (block?.type === 'tool_result') {
        if (msg.role !== 'user' || typeof block.tool_use_id !== 'string' || !block.tool_use_id) throw protocolError(`Anthropic messages[${i}] tool_result requires user role and tool_use_id`);
        result.messages.push({ role: 'tool', tool_call_id: block.tool_use_id, content: block.content === undefined ? '' : contentPartsForToolResult(block.content, `messages[${i}].content[${j}]`) });
      } else if (block?.type === 'tool_use') {
        if (msg.role !== 'assistant' || typeof block.id !== 'string' || typeof block.name !== 'string') throw protocolError(`Anthropic messages[${i}] tool_use has an unsupported structure`);
        toolCalls.push({ id: block.id, type: 'function', function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) } });
      } else regular.push(block);
    }
    if (regular.length) {
      const content = anthropicContentToChat(regular, `messages[${i}].content`);
      const out = { role: msg.role, content };
      if (toolCalls.length) out.tool_calls = toolCalls;
      result.messages.push(out);
    } else if (toolCalls.length) result.messages.push({ role: msg.role, content: null, tool_calls: toolCalls });
  }
  if (value.tools !== undefined) {
    if (!Array.isArray(value.tools)) throw protocolError('Anthropic tools must be an array');
    result.tools = value.tools.map((tool, index) => {
      if (!tool || typeof tool.name !== 'string' || !tool.input_schema || typeof tool.input_schema !== 'object') throw protocolError(`Anthropic tools[${index}] has an unsupported structure`);
      const fn = { name: tool.name, parameters: tool.input_schema };
      if (tool.description !== undefined) fn.description = tool.description;
      return { type: 'function', function: fn };
    });
  }
  const toolChoice = anthropicToolChoiceToChat(value.tool_choice);
  if (toolChoice !== undefined) result.tool_choice = toolChoice;
  return result;
}

function responsesImageToChat(part, label) {
  if (typeof part.image_url !== 'string') throw protocolError(`${label} input_image requires image_url`);
  return { type: 'image_url', image_url: { url: part.image_url, ...(part.detail ? { detail: part.detail } : {}) } };
}

function responsesMessageContent(content, label) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) throw protocolError(`${label} content must be a string or array`);
  return content.map((part, index) => {
    if (part?.type === 'input_text' && typeof part.text === 'string') return { type: 'text', text: part.text };
    if (part?.type === 'input_image') return responsesImageToChat(part, `${label}[${index}]`);
    throw protocolError(`${label}[${index}] type "${part?.type}" is unsupported`);
  });
}

function responsesToolChoiceToChat(choice) {
  if (choice === undefined) return undefined;
  if (choice === 'auto' || choice === 'none' || choice === 'required') return choice;
  if (choice && typeof choice === 'object' && choice.type === 'function' && typeof choice.name === 'string') return { type: 'function', function: { name: choice.name } };
  throw protocolError('Responses tool_choice has an unsupported structure');
}

function responsesToChatRequest(value) {
  requireObject(value, 'Responses request');
  const result = { model: value.model, messages: [] };
  if (value.instructions !== undefined) result.messages.push({ role: 'system', content: responsesMessageContent(value.instructions, 'instructions') });
  if (typeof value.input === 'string') result.messages.push({ role: 'user', content: value.input });
  else if (Array.isArray(value.input)) {
    for (let i = 0; i < value.input.length; i++) {
      const item = value.input[i];
      requireObject(item, `Responses input[${i}]`);
      if (item.type === 'message') {
        if (!['user', 'assistant', 'system'].includes(item.role)) throw protocolError(`Responses input[${i}] message role is unsupported`);
        result.messages.push({ role: item.role, content: responsesMessageContent(item.content, `input[${i}].content`) });
      } else if (item.type === 'function_call') {
        if (typeof item.call_id !== 'string' || typeof item.name !== 'string') throw protocolError(`Responses input[${i}] function_call is incomplete`);
        result.messages.push({ role: 'assistant', content: null, tool_calls: [{ id: item.call_id, type: 'function', function: { name: item.name, arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}) } }] });
      } else if (item.type === 'function_call_output') {
        if (typeof item.call_id !== 'string') throw protocolError(`Responses input[${i}] function_call_output is incomplete`);
        result.messages.push({ role: 'tool', tool_call_id: item.call_id, content: typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? '') });
      } else throw protocolError(`Responses input[${i}] type "${item.type}" is unsupported`);
    }
  } else if (value.input !== undefined) throw protocolError('Responses input must be a string or array');
  if (value.max_output_tokens !== undefined) result.max_tokens = value.max_output_tokens;
  for (const key of ['temperature', 'top_p', 'stream']) if (value[key] !== undefined) result[key] = value[key];
  const choice = responsesToolChoiceToChat(value.tool_choice);
  if (choice !== undefined) result.tool_choice = choice;
  if (value.tools !== undefined) {
    if (!Array.isArray(value.tools)) throw protocolError('Responses tools must be an array');
    result.tools = value.tools.map((tool, index) => {
      if (!tool || tool.type !== 'function' || typeof tool.name !== 'string') throw protocolError(`Responses tools[${index}] is unsupported`);
      const fn = { name: tool.name, parameters: tool.parameters ?? {} };
      if (tool.description !== undefined) fn.description = tool.description;
      if (tool.strict !== undefined) fn.strict = tool.strict;
      return { type: 'function', function: fn };
    });
  }
  return result;
}

function chatToAnthropic(value) {
  requireObject(value, 'Chat Completions request');
  if (!Array.isArray(value.messages)) throw protocolError('messages must be an array');
  const result = {};
  for (const key of ['model', 'temperature', 'top_p', 'stop', 'metadata', 'stream']) {
    if (value[key] !== undefined) result[key === 'stop' ? 'stop_sequences' : key] = value[key];
  }
  if (value.max_tokens !== undefined || value.max_completion_tokens !== undefined) {
    result.max_tokens = value.max_tokens ?? value.max_completion_tokens;
  }
  if (value.tools !== undefined) {
    if (!Array.isArray(value.tools)) throw protocolError('tools must be an array');
    result.tools = value.tools.map((tool, index) => {
      const fn = tool?.function;
      if (tool?.type !== 'function' || !fn || typeof fn.name !== 'string') throw protocolError(`tools[${index}] must be a function tool`);
      const converted = { name: fn.name, input_schema: fn.parameters ?? { type: 'object', properties: {} } };
      if (fn.description !== undefined) converted.description = fn.description;
      return converted;
    });
  }
  if (value.tool_choice !== undefined) {
    const choice = value.tool_choice;
    if (choice === 'auto') result.tool_choice = { type: 'auto' };
    else if (choice === 'required') result.tool_choice = { type: 'any' };
    else if (choice === 'none') throw protocolError('tool_choice "none" has no equivalent in the Anthropic Messages API');
    else if (choice && typeof choice === 'object' && choice.type === 'function' && typeof choice.function?.name === 'string') {
      result.tool_choice = { type: 'tool', name: choice.function.name };
    } else throw protocolError('tool_choice has an unsupported structure');
  }
  const messages = [];
  const append = (role, content) => {
    const previous = messages[messages.length - 1];
    if (previous?.role === role) previous.content = previous.content.concat(content);
    else messages.push({ role, content });
  };
  const systems = [];
  for (let i = 0; i < value.messages.length; i++) {
    const msg = value.messages[i];
    requireObject(msg, `messages[${i}]`);
    if (msg.role === 'system' || msg.role === 'developer') {
      systems.push({ type: 'text', text: messageContentToText(msg.content, `messages[${i}]`) });
      continue;
    }
    if (msg.role === 'tool') {
      if (typeof msg.tool_call_id !== 'string' || !msg.tool_call_id) throw protocolError(`messages[${i}] tool message requires tool_call_id`);
      append('user', [{ type: 'tool_result', tool_use_id: msg.tool_call_id, content: messageContentToText(msg.content, `messages[${i}]`) }]);
      continue;
    }
    if (msg.role !== 'user' && msg.role !== 'assistant') throw protocolError(`messages[${i}] role "${msg.role}" is unsupported`);
    const blocks = [];
    if (msg.content !== null && msg.content !== undefined) {
      const text = messageContentToText(msg.content, `messages[${i}]`);
      if (text.length || !Array.isArray(msg.content) || msg.content.length) blocks.push({ type: 'text', text });
    }
    if (msg.tool_calls !== undefined) {
      if (msg.role !== 'assistant' || !Array.isArray(msg.tool_calls)) throw protocolError(`messages[${i}] tool_calls are only supported on assistant messages`);
      for (let j = 0; j < msg.tool_calls.length; j++) {
        const call = msg.tool_calls[j];
        if (call?.type !== 'function' || typeof call.id !== 'string' || typeof call.function?.name !== 'string') {
          throw protocolError(`messages[${i}].tool_calls[${j}] has an unsupported structure`);
        }
        blocks.push({ type: 'tool_use', id: call.id, name: call.function.name,
          input: normalizeToolArguments(call.function.arguments, `messages[${i}].tool_calls[${j}]`) });
      }
    }
    if (blocks.length === 0) blocks.push({ type: 'text', text: '' });
    append(msg.role, blocks);
  }
  if (systems.length) result.system = systems;
  result.messages = messages;
  return result;
}

function anthropicStopReason(reason) {
  if (reason === 'end_turn' || reason === 'stop_sequence') return 'stop';
  if (reason === 'max_tokens') return 'length';
  if (reason === 'tool_use') return 'tool_calls';
  return reason ?? 'stop';
}

function anthropicToChat(value, model) {
  requireObject(value, 'Anthropic Message');
  if (!Array.isArray(value.content)) throw protocolError('Anthropic Message content must be an array');
  const text = [];
  const toolCalls = [];
  for (let i = 0; i < value.content.length; i++) {
    const block = value.content[i];
    if (block?.type === 'text' && typeof block.text === 'string') text.push(block.text);
    else if (block?.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
      toolCalls.push({ id: block.id, type: 'function', function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) } });
    } else throw protocolError(`Anthropic content block ${i} is unsupported`);
  }
  const message = { role: 'assistant', content: text.length ? text.join('') : null };
  if (toolCalls.length) message.tool_calls = toolCalls;
  const usage = value.usage && typeof value.usage === 'object' ? {
    prompt_tokens: value.usage.input_tokens ?? 0,
    completion_tokens: value.usage.output_tokens ?? 0,
    total_tokens: (value.usage.input_tokens ?? 0) + (value.usage.output_tokens ?? 0)
  } : undefined;
  const response = {
    id: value.id,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: model ?? value.model,
    choices: [{ index: 0, message, finish_reason: anthropicStopReason(value.stop_reason) }]
  };
  if (usage) response.usage = usage;
  return response;
}

function anthropicSseToChatEvents() {
  const state = { id: undefined, model: undefined, created: Math.floor(Date.now() / 1000), blocks: new Map(), nextToolIndex: 0, failed: false, stopped: false };
  const updateUsage = usage => {
    if (!usage) return state.usage;
    const input = usage.input_tokens ?? state.usage?.prompt_tokens ?? 0;
    const output = usage.output_tokens ?? state.usage?.completion_tokens ?? 0;
    state.usage = { prompt_tokens: input, completion_tokens: output, total_tokens: usage.total_tokens ?? input + output };
    return state.usage;
  };
  const chunk = (delta, finishReason = null, usage) => {
    const value = { id: state.id ?? 'chatcmpl-anthropic-stream', object: 'chat.completion.chunk', created: state.created,
      model: state.model ?? '', choices: [{ index: 0, delta, finish_reason: finishReason }] };
    if (usage) value.usage = usage;
    return `data: ${JSON.stringify(value)}\n\n`;
  };
  const handle = (event) => {
    if (state.failed) throw protocolError('stream already failed');
    if (state.stopped) throw protocolError('received event after message_stop');
    if (!event || typeof event !== 'object') throw protocolError('SSE event must be an object');
    const type = event.type ?? event.event;
    const out = [];
    if (type === 'error') {
      state.failed = true;
      const message = event.error?.message ?? event.message ?? 'Anthropic stream error';
      throw protocolError(message);
    }
    if (type === 'message_start') {
      const message = event.message ?? {};
      state.id = message.id;
      state.model = message.model;
      out.push(chunk({ role: 'assistant' }, null, updateUsage(message.usage)));
    } else if (type === 'content_block_start') {
      const index = event.index;
      const block = event.content_block;
      if (!Number.isInteger(index) || !block) throw protocolError('content_block_start requires index and content_block');
      if (block.type === 'text') {
        state.blocks.set(index, { type: 'text', text: block.text ?? '' });
        if (block.text) out.push(chunk({ content: block.text }));
      } else if (block.type === 'tool_use') {
        const toolIndex = state.nextToolIndex++;
        state.blocks.set(index, { type: 'tool_use', toolIndex, id: block.id, name: block.name, arguments: '' });
        out.push(chunk({ tool_calls: [{ index: toolIndex, id: block.id, type: 'function', function: { name: block.name, arguments: '' } }] }));
        if (block.input && Object.keys(block.input).length) {
          const args = JSON.stringify(block.input);
          state.blocks.get(index).arguments = args;
          out.push(chunk({ tool_calls: [{ index: toolIndex, function: { arguments: args } }] }));
        }
      } else throw protocolError(`content block type "${block.type}" is unsupported`);
    } else if (type === 'content_block_delta') {
      const current = state.blocks.get(event.index);
      if (!current) throw protocolError(`content_block_delta references unknown index ${event.index}`);
      const delta = event.delta;
      if (current.type === 'text' && delta?.type === 'text_delta' && typeof delta.text === 'string') {
        current.text += delta.text;
        out.push(chunk({ content: delta.text }));
      } else if (current.type === 'tool_use' && delta?.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
        current.arguments += delta.partial_json;
        out.push(chunk({ tool_calls: [{ index: current.toolIndex, function: { arguments: delta.partial_json } }] }));
      } else throw protocolError('content_block_delta type does not match its block');
    } else if (type === 'message_delta') {
      const reason = event.delta?.stop_reason;
      const finishReason = reason && !state.finishReason ? anthropicStopReason(reason) : null;
      if (finishReason) state.finishReason = finishReason;
      out.push(chunk({}, finishReason, updateUsage(event.usage)));
    } else if (type === 'message_stop') {
      state.stopped = true;
      out.push('data: [DONE]\n\n');
    }
    return out.join('');
  };
  return { handle, push: handle, state };
}

function chatSseToAnthropicEvents() {
  const state = {
    started: false,
    stopped: false,
    failed: false,
    id: undefined,
    model: undefined,
    textBlock: undefined,
    tools: new Map(),
    nextBlockIndex: 0,
    finishReason: undefined,
    usage: undefined,
    messageDeltaEmitted: false
  };
  const frame = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  const stopReason = reason => {
    if (reason === 'stop' || reason === null || reason === undefined) return 'end_turn';
    if (reason === 'tool_calls') return 'tool_use';
    if (reason === 'length') return 'max_tokens';
    throw protocolError(`Unsupported OpenAI finish_reason "${reason}"`);
  };
  const usageOf = usage => {
    if (!usage || typeof usage !== 'object') return undefined;
    const input = usage.prompt_tokens ?? usage.input_tokens ?? 0;
    const output = usage.completion_tokens ?? usage.output_tokens ?? 0;
    if (!Number.isFinite(input) || !Number.isFinite(output)) throw protocolError('OpenAI stream usage must contain numeric token counts');
    return { input_tokens: input, output_tokens: output };
  };
  const ensureStarted = chunk => {
    if (state.started) return '';
    if (!chunk || typeof chunk !== 'object') throw protocolError('OpenAI SSE chunk must be an object');
    state.id = typeof chunk.id === 'string' ? chunk.id : `msg_${Date.now()}`;
    state.model = typeof chunk.model === 'string' ? chunk.model : '';
    state.started = true;
    const startUsage = usageOf(chunk.usage);
    if (startUsage) state.usage = startUsage;
    return frame('message_start', { type: 'message_start', message: {
      id: state.id, type: 'message', role: 'assistant', model: state.model,
      content: [], stop_reason: null, stop_sequence: null,
      usage: { input_tokens: startUsage?.input_tokens ?? 0, output_tokens: startUsage?.output_tokens ?? 0 }
    } });
  };
  const closeBlocks = () => {
    let out = '';
    if (state.textBlock !== undefined) {
      out += frame('content_block_stop', { type: 'content_block_stop', index: state.textBlock });
      state.textBlock = undefined;
    }
    for (const item of state.tools.values()) {
      if (!item.closed) {
        out += frame('content_block_stop', { type: 'content_block_stop', index: item.blockIndex });
        item.closed = true;
      }
    }
    return out;
  };
  const finish = (reason, usage) => {
    if (state.failed) throw protocolError('stream already failed');
    if (state.stopped) throw protocolError('stream already stopped');
    if (!state.started) throw protocolError('cannot finish before an assistant chunk');
    if (reason !== undefined) state.finishReason = stopReason(reason);
    if (usage !== undefined) state.usage = usageOf(usage);
    let out = closeBlocks();
    if (!state.messageDeltaEmitted) {
      out += frame('message_delta', { type: 'message_delta', delta: { stop_reason: state.finishReason ?? 'end_turn', stop_sequence: null }, usage: state.usage ?? { input_tokens: 0, output_tokens: 0 } });
      state.messageDeltaEmitted = true;
    }
    out += frame('message_stop', { type: 'message_stop' });
    state.stopped = true;
    return out;
  };
  const handle = chunk => {
    if (state.failed) throw protocolError('stream already failed');
    if (state.stopped) throw protocolError('received chunk after message_stop');
    if (!chunk || typeof chunk !== 'object' || Array.isArray(chunk)) throw protocolError('OpenAI SSE chunk must be an object');
    if (chunk.error) {
      state.failed = true;
      throw protocolError(chunk.error.message ?? 'OpenAI stream error');
    }
    let out = ensureStarted(chunk);
    if (chunk.usage !== undefined) state.usage = usageOf(chunk.usage);
    const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
    if (choice) {
      const delta = choice.delta ?? {};
      if (!delta || typeof delta !== 'object' || Array.isArray(delta)) throw protocolError('OpenAI choice delta must be an object');
      if (typeof delta.content === 'string' && delta.content.length) {
        if (state.textBlock === undefined) {
          state.textBlock = state.nextBlockIndex++;
          out += frame('content_block_start', { type: 'content_block_start', index: state.textBlock, content_block: { type: 'text', text: '' } });
        }
        out += frame('content_block_delta', { type: 'content_block_delta', index: state.textBlock, delta: { type: 'text_delta', text: delta.content } });
      }
      if (delta.tool_calls !== undefined) {
        if (!Array.isArray(delta.tool_calls)) throw protocolError('OpenAI delta.tool_calls must be an array');
        for (const call of delta.tool_calls) {
          if (!Number.isInteger(call?.index) || call.index < 0) throw protocolError('OpenAI tool call requires a non-negative integer index');
          let item = state.tools.get(call.index);
          if (!item) {
            const fn = call.function;
            if (!fn || typeof call.id !== 'string' || typeof fn.name !== 'string') throw protocolError('First OpenAI tool call chunk requires id and function.name');
            item = { blockIndex: state.nextBlockIndex++, id: call.id, name: fn.name, arguments: '', closed: false };
            state.tools.set(call.index, item);
            out += frame('content_block_start', { type: 'content_block_start', index: item.blockIndex,
              content_block: { type: 'tool_use', id: item.id, name: item.name, input: {} } });
          }
          const partial = call.function?.arguments;
          if (partial !== undefined) {
            if (typeof partial !== 'string') throw protocolError('OpenAI tool call arguments must be a string');
            item.arguments += partial;
            if (partial.length) out += frame('content_block_delta', { type: 'content_block_delta', index: item.blockIndex,
              delta: { type: 'input_json_delta', partial_json: partial } });
          }
        }
      }
      if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
        state.finishReason = stopReason(choice.finish_reason);
        out += frame('message_delta', { type: 'message_delta', delta: { stop_reason: state.finishReason, stop_sequence: null }, usage: state.usage ?? { input_tokens: 0, output_tokens: 0 } });
        state.messageDeltaEmitted = true;
      }
    }
    return out;
  };
  return { handle, push: handle, finish, stop: finish, state };
}

function chatToAnthropicResponse(chat, model) {
  requireObject(chat, 'Chat completion');
  const choice = Array.isArray(chat.choices) ? chat.choices[0] : undefined;
  const message = choice?.message;
  if (!message || typeof message !== 'object') throw protocolError('Chat completion requires choices[0].message');
  const content = [];
  if (typeof message.content === 'string' && message.content.length) content.push({ type: 'text', text: message.content });
  else if (message.content !== null && message.content !== undefined) throw protocolError('Chat completion message content must be a string or null');
  if (message.tool_calls !== undefined) {
    if (!Array.isArray(message.tool_calls)) throw protocolError('Chat completion tool_calls must be an array');
    for (let i = 0; i < message.tool_calls.length; i++) {
      const call = message.tool_calls[i];
      if (call?.type !== 'function' || typeof call.id !== 'string' || typeof call.function?.name !== 'string') throw protocolError(`tool_calls[${i}] has an unsupported structure`);
      content.push({ type: 'tool_use', id: call.id, name: call.function.name, input: normalizeToolArguments(call.function.arguments, `tool_calls[${i}]`) });
    }
  }
  const result = { id: chat.id, type: 'message', role: 'assistant', model: model ?? chat.model,
    content, stop_reason: chatStopToAnthropic(choice.finish_reason), stop_sequence: null };
  if (chat.usage && typeof chat.usage === 'object') {
    result.usage = { input_tokens: chat.usage.prompt_tokens ?? 0, output_tokens: chat.usage.completion_tokens ?? 0 };
  }
  return result;
}

function chatStopToAnthropic(reason) {
  if (reason === 'length') return 'max_tokens';
  if (reason === 'tool_calls') return 'tool_use';
  if (reason === 'stop' || reason === null || reason === undefined) return 'end_turn';
  if (reason === 'content_filter') return 'end_turn';
  return reason;
}

function chatToResponsesResponse(chat, model) {
  requireObject(chat, 'Chat completion');
  const choice = Array.isArray(chat.choices) ? chat.choices[0] : undefined;
  const message = choice?.message;
  if (!message || typeof message !== 'object') throw protocolError('Chat completion requires choices[0].message');
  const output = [];
  if (typeof message.content === 'string' && message.content.length) {
    output.push({ type: 'message', id: chat.id, status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: message.content, annotations: [] }] });
  }
  if (message.tool_calls !== undefined) {
    if (!Array.isArray(message.tool_calls)) throw protocolError('Chat completion tool_calls must be an array');
    for (let i = 0; i < message.tool_calls.length; i++) {
      const call = message.tool_calls[i];
      if (call?.type !== 'function' || typeof call.id !== 'string' || typeof call.function?.name !== 'string') throw protocolError(`tool_calls[${i}] has an unsupported structure`);
      output.push({ type: 'function_call', id: call.id, call_id: call.id, name: call.function.name, arguments: call.function.arguments ?? '{}', status: 'completed' });
    }
  }
  const result = { id: chat.id, object: 'response', created_at: chat.created, status: 'completed', model: model ?? chat.model, output, output_text: message.content || '' };
  if (chat.usage && typeof chat.usage === 'object') { result.usage = { input_tokens: chat.usage.prompt_tokens ?? 0, output_tokens: chat.usage.completion_tokens ?? 0, total_tokens: chat.usage.total_tokens ?? 0 }; }
  return result;
}

function anthropicHeaders(profile = {}) {
  const headers = { 'anthropic-version': '2023-06-01', 'content-type': 'application/json', accept: profile.stream ? 'text/event-stream' : 'application/json' };
  if (profile.apiKey !== undefined) headers['x-api-key'] = profile.apiKey;
  return headers;
}

module.exports = { chatToAnthropic, anthropicToChat, anthropicToChatRequest, responsesToChatRequest,
  chatToAnthropicResponse, chatToResponsesResponse, anthropicSseToChatEvents, chatSseToAnthropicEvents, anthropicHeaders };
