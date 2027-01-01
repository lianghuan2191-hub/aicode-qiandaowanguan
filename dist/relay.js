'use strict';

const http = require('node:http');
const dns = require('node:dns');
const { randomUUID, timingSafeEqual } = require('node:crypto');
const { once } = require('node:events');
const { isIPv4 } = require('node:net');
const { anthropicHeaders, anthropicToChat, anthropicToChatRequest, chatToAnthropic, chatToAnthropicResponse, chatToResponsesResponse, chatSseToAnthropicEvents, anthropicSseToChatEvents, responsesToChatRequest } = require('./protocols');
const { trimChatInput, trimResponsesInput } = require('./context');
const { pickKey, classifyFailure } = require('./key-pool');
const { applyTurnGuard } = require('./turn-guard');

dns.setDefaultResultOrder('ipv4first');

const HOST = '127.0.0.1';
const MAX_BYTES = 2 * 1024 * 1024;
const INPUT_MS = 15000;
const UPSTREAM_MS = 600000;
const POST_PATHS = new Map([
  ['/v1/chat/completions', '/chat/completions'],
  ['/v1/responses', '/responses'],
  ['/v1/messages', '/messages']
]);
const FORWARD_HEADER = /^(?:user-agent|originator|openai-beta|x-app|x-stainless-[a-z0-9-]+|x-codex-[a-z0-9-]+|anthropic-version|anthropic-beta|session-id|thread-id|x-client-request-id)$/;

function validToken(value) {
  return typeof value === 'string' && /^[\x21-\x7e]+$/.test(value);
}

function authorized(req, token) {
  const fields = req.headersDistinct.authorization;
  if (fields?.length !== 1 || !/^Bearer /i.test(fields[0])) return false;
  const supplied = Buffer.from(fields[0].slice(7));
  return supplied.length === token.length && timingSafeEqual(supplied, token);
}

function safeBase(base) {
  if (typeof base !== 'string' || !/^https?:\/\/[^/]/i.test(base) || /[\s\\?#]/.test(base)) return;
  let url;
  try { url = new URL(base); } catch { return; }
  if (url.username || url.password || !/\/v1\/?$/.test(url.pathname)) return;
  if (url.protocol === 'http:') {
    if (url.hostname === 'localhost') url.hostname = HOST;
    const host = url.hostname;
    if (host !== '[::1]' && !(isIPv4(host) && host.startsWith('127.'))) return;
  }
  return url.href.replace(/\/$/, '');
}

function modelIndex(routes, token) {
  const index = new Map();
  for (const item of routes) {
    const base = safeBase(item?.base);
    if (!base || !validToken(item.key) || token.equals(Buffer.from(item.key)) || !Array.isArray(item.models)) continue;
    const ms = item.latencyMs;
    const route = { base, key: item.key, siteId: item.siteId, providerId: item.providerId || item.siteId,
      accountId: item.accountId, keyId: item.keyId || '', keyLabel: item.keyLabel || '', secretRef: item.secretRef,
      siteName: typeof item.siteName === 'string' ? item.siteName.slice(0, 100) : '',
      accountName: typeof item.accountName === 'string' ? item.accountName.slice(0, 100) : '',
      latencyMs: Number.isFinite(ms) && ms >= 0 ? ms : Infinity,
      protocol: item.protocol || 'auto', clientProfile: item.clientProfile || 'native',
      strategy: item.strategy || 'order', weight: item.weight, priority: item.priority,
      models: Array.isArray(item.models) ? item.models.slice(0, 300) : [],
      modelMap: item.modelMap && typeof item.modelMap === 'object' && !Array.isArray(item.modelMap) ? item.modelMap : {},
      cooldownUntil: Number.isSafeInteger(item.cooldownUntil) && item.cooldownUntil > 0 ? item.cooldownUntil : 0,
      contextPolicy: item.contextPolicy || null, turnGuard:item.turnGuard || null, retryServerErrors: item.retryServerErrors !== false,
      forceBearer:item.forceBearer === true, allowCrossProviderFallback: item.allowCrossProviderFallback === true };
    for (const model of new Set(item.models)) {
      if (typeof model !== 'string' || !model.trim()) continue;
      if (!index.has(model)) index.set(model, []);
      index.get(model).push(route);
    }
  }
  return index;
}

function sendJson(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

function fail(res, status, message) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) return res.destroy();
  res.setHeader('Connection', 'close');
  if (status === 401) res.setHeader('WWW-Authenticate', 'Bearer');
  sendJson(res, status, { error: { type: 'relay_error', message } });
}

async function readInput(req) {
  if (Number(req.headers['content-length']) > MAX_BYTES) return { tooLarge: true };
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > MAX_BYTES) return { tooLarge: true };
    chunks.push(chunk);
  }
  try {
    const body = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes));
    const value = JSON.parse(body);
    return { body, value, model: value?.model, stream: value?.stream === true };
  } catch {
    return {};
  }
}

function tokenCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function readUsage(usage) {
  if (!usage) return null;
  const inputTokens = tokenCount(usage.input_tokens) ?? tokenCount(usage.prompt_tokens);
  const outputTokens = tokenCount(usage.output_tokens) ?? tokenCount(usage.completion_tokens);
  const totalTokens = tokenCount(usage.total_tokens);
  return totalTokens === null && inputTokens === null && outputTokens === null ? null : { totalTokens, inputTokens, outputTokens };
}

function mergeUsage(current, observed) {
  if (!observed) return current;
  const inputTokens = observed.inputTokens ?? current?.inputTokens ?? null;
  const outputTokens = observed.outputTokens ?? current?.outputTokens ?? null;
  const totalTokens = observed.totalTokens ??
    (inputTokens !== null && outputTokens !== null ? tokenCount(inputTokens + outputTokens) : null);
  return { totalTokens, inputTokens, outputTokens };
}

const FAILED_EVENTS = new Set(['error', 'response.error', 'response.failed', 'response.incomplete', 'response.cancelled', 'response.canceled']);
const FAILED_STATES = new Set(['failed', 'error', 'incomplete', 'cancelled', 'canceled']);

function observe(metrics, value, stream = false) {
  const response = value?.response;
  const choices = Array.isArray(value?.choices) ? value.choices : [];
  if (value?.error || response?.error || value?.success === false || FAILED_EVENTS.has(value?.type) ||
      FAILED_STATES.has(value?.stop_reason) || FAILED_STATES.has(value?.delta?.stop_reason) ||
      FAILED_STATES.has(value?.status) || FAILED_STATES.has(response?.status) ||
      choices.some(choice => FAILED_STATES.has(choice?.finish_reason))) {
    metrics.failed = true;
  }
  metrics.usage = mergeUsage(metrics.usage, readUsage(response?.usage) ?? readUsage(value?.usage) ?? readUsage(value?.message?.usage));
  if (!stream) {
    const status = response?.status ?? value?.status;
    const complete = metrics.path === '/messages' ? Array.isArray(value?.content) && value.stop_reason !== null
      : metrics.path === '/responses' ? status === 'completed' || Array.isArray(value?.output) || typeof value?.output_text === 'string'
      : choices.length && choices.every(choice => choice?.message && choice.finish_reason !== null);
    if (!complete || status === 'in_progress' || status === 'queued') metrics.failed = true;
  } else if (metrics.path === '/messages') {
    if (value?.type === 'message_start') metrics.startedMessage = true;
    if (value?.type === 'message_stop' && metrics.startedMessage) metrics.completed = true;
  } else if (metrics.path === '/responses') {
    if (value?.type === 'response.completed' || response?.status === 'completed') metrics.completed = true;
  } else if (choices.length) {
    metrics.hasChoices = true;
    if (choices.some(choice => choice?.finish_reason)) metrics.completed = true;
  }
}

function forwardObserver(type, metrics) {
  const decoder = new TextDecoder();
  if (type === 'application/json') {
    let size = 0, text = '';
    return {
      write(bytes) {
        size += bytes.byteLength;
        if (size <= MAX_BYTES) text += decoder.decode(bytes, { stream: true });
        else text = '';
      },
      end() {
        if (size > MAX_BYTES) { metrics.failed = true; return; }
        try { observe(metrics, JSON.parse(text + decoder.decode())); }
        catch { metrics.failed = true; }
      }
    };
  }

  let pending = '', data = '', skip = false, afterCR = false;
  let eventName = '';
  function dispatch() {
    const payload = data.trim();
    if (payload === '[DONE]') { if (metrics.hasChoices) metrics.completed = true; return; }
    if (!payload) return;
    let value;
    try { value = JSON.parse(payload); } catch { metrics.failed = true; return; }
    if (eventName && value && typeof value === 'object') value.type ??= eventName;
    observe(metrics, value, true);
  }
  function line() {
    if (!pending) {
      if (!skip) dispatch();
      else metrics.failed = true;
      eventName = '';
      skip = false;
      data = '';
    } else if (pending.startsWith('event:')) {
      eventName = pending.slice(6).trim();
      if (FAILED_EVENTS.has(eventName)) metrics.failed = true;
    } else if (!skip && pending.startsWith('data:')) {
      data += pending.slice(5).replace(/^ /, '') + '\n';
    }
    pending = '';
  }
  function feed(text) {
    let start = 0;
    for (let i = 0; i <= text.length; i++) {
      if (i < text.length && text[i] !== '\r' && text[i] !== '\n') continue;
      if (i > start) {
        afterCR = false;
        if (data.length + pending.length + i - start > MAX_BYTES) {
          skip = true;
          pending = ' ';
          data = '';
        } else pending += text.slice(start, i);
      }
      if (i === text.length) break;
      if (!afterCR || text[i] !== '\n') line();
      afterCR = text[i] === '\r';
      start = i + 1;
    }
  }
  return {
    write(bytes) {
      for (let i = 0; i < bytes.length; i += 16384) {
        feed(decoder.decode(bytes.subarray(i, i + 16384), { stream: true }));
      }
    },
    end() {
      feed(decoder.decode());
      if (pending) line();
      line();
      if (!metrics.completed) metrics.failed = true;
    }
  };
}

async function forward(res, upstream, signal, metrics) {
  const type = upstream.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (signal.aborted || upstream.redirected || !upstream.ok || !upstream.body ||
      (type !== 'application/json' && type !== 'text/event-stream')) {
    upstream.body?.cancel().catch(() => {});
    if (signal.aborted) return;
    const code = upstream.status >= 400 && upstream.status <= 599 ? upstream.status : 502;
    return fail(res, code, 'Upstream request failed');
  }
  res.statusCode = upstream.status;
  res.setHeader('Content-Type', `${type}; charset=utf-8`);
  if (type === 'text/event-stream') res.flushHeaders();
  const observer = forwardObserver(type, metrics);
  const reader = upstream.body.getReader();
  const cancel = () => reader.cancel().catch(() => {});
  signal.addEventListener('abort', cancel, { once: true });
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (signal.aborted) return;
      if (done) {
        observer.end();
        return res.end();
      }
      if (!res.write(value)) await once(res, 'drain', { signal });
      observer.write(value);
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

const CODEX_USER_AGENT = 'codex_cli_rs/0.169.0';
const CODEX_ORIGINATOR = 'codex_cli_rs';
const CODEX_HOST = /(?:^|\.)(?:xingchiapi\.com|apikey\.casa|apifuli\.com|openminds\.one)$/i;
const FALLBACK_STATUS = new Set([400, 404, 405, 406, 415, 422]);
const ENDPOINT_REFUSAL = /(?:endpoint|route|api path|request path|responses api|chat completions(?: api)?)[^.!?\n]{0,120}(?:not found|unknown|unsupported|not supported|does not exist|does not support|only supports?|method not allowed|not implemented)|(?:not found|unknown|unsupported|not supported|does not exist|does not support|only supports?|method not allowed|not implemented)[^.!?\n]{0,120}(?:endpoint|route|api path|request path|responses api|chat completions(?: api)?)|(?:cannot|can't) (?:post|put|patch|delete) (?:v1 )?(?:chat completions|responses)\b/i;
const FORMAT_REFUSAL = /(?:unsupported (?:media type|content[- ]type|accept|parameter|field|request parameter|request field|request format|payload format|json|stream|format)|(?:unknown|unrecognized) (?:request )?(?:parameter|field)|invalid (?:request format|content[- ]type|json)|malformed json|(?:stream|streaming)(?: mode)? (?:is )?required|must (?:be )?stream(?:ing)?|only supports? (?:streaming|json)|only streaming requests?|expected (?:content[- ]type|request format)|(?:request )?format[^.!?\n]{0,80}(?:unsupported|not supported|invalid|required|expected)|content[- ]type[^.!?\n]{0,80}(?:required|must|expected)|accept header[^.!?\n]{0,80}(?:required|must|expected))/i;
const MODEL_REFUSAL = /(?:model|deployment|engine)[^.!?\n]{0,40}(?:not found|unknown|unavailable|invalid|unsupported)|(?:not found|unknown|unavailable|invalid|unsupported)[^.!?\n]{0,40}(?:model|deployment|engine)/i;

function upstreamType(upstream) {
  return upstream.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
}

function codexHost(base) {
  try { return CODEX_HOST.test(new URL(base).hostname); } catch { return false; }
}

function usable(upstream) {
  const type = upstreamType(upstream);
  return !upstream.redirected && upstream.ok && !!upstream.body && (type === 'application/json' || type === 'text/event-stream');
}

async function discard(upstream) {
  try { await upstream.body?.cancel(); } catch { /* Body already consumed or unavailable. */ }
}

async function compatibilityRefusal(upstream) {
  if (!FALLBACK_STATUS.has(upstream.status)) return false;
  if ([405, 406, 415].includes(upstream.status)) return true;
  const reader = upstream.body?.getReader();
  if (!reader) return false;
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  let complete = false;
  try {
    while (size < 8192) {
      const { done, value } = await reader.read();
      if (done) { complete = true; break; }
      const bytes = Buffer.from(value);
      const part = bytes.subarray(0, 8192 - size);
      text += decoder.decode(part, { stream: true });
      size += part.length;
      if (part.length < bytes.length) break;
    }
  } catch {
    return false;
  } finally {
    if (!complete) {
      try { await reader.cancel(); } catch { /* Body already errored or unavailable. */ }
    }
    reader.releaseLock();
  }
  text += decoder.decode();
  try {
    const value = JSON.parse(text);
    const error = value?.error;
    text = [typeof error === 'string' ? error : '', error?.code, error?.type, error?.message,
      value?.code, value?.type, value?.message, value?.detail].filter(item => typeof item === 'string').join(' ');
  } catch { /* Non-JSON error bodies are checked as text. */ }
  text = text.replace(/[\/_-]+/g, ' ');
  return !MODEL_REFUSAL.test(text) && (ENDPOINT_REFUSAL.test(text) || FORMAT_REFUSAL.test(text));
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content == null ? '' : String(content);
  return content.map(part => typeof part === 'string' ? part : part?.text || '').join('');
}

function responseContent(content) {
  if (!Array.isArray(content)) return content == null ? '' : String(content);
  return content.map(part => {
    if (typeof part === 'string') return { type: 'input_text', text: part };
    if (part?.type === 'text') return { type: 'input_text', text: part.text || '' };
    if (part?.type === 'image_url') {
      const image = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
      return { type: 'input_image', image_url: image, ...(part.image_url?.detail ? { detail: part.image_url.detail } : {}) };
    }
    if (part?.type === 'input_text' || part?.type === 'input_image') return part;
    return { type: 'input_text', text: textOf(part) };
  });
}

function chatToResponses(value) {
  if (!value || !Array.isArray(value.messages)) throw new Error('Invalid chat messages');
  const input = [];
  const instructions = [];
  for (const message of value.messages) {
    if (!message || typeof message !== 'object') continue;
    if (message.role === 'system' || message.role === 'developer') instructions.push(textOf(message.content));
    else if (message.role === 'user') input.push({ role: 'user', content: responseContent(message.content) });
    else if (message.role === 'assistant') {
      const text = textOf(message.content);
      if (text) input.push({ role: 'assistant', content: text });
      for (const call of message.tool_calls || []) {
        input.push({ type: 'function_call', call_id: call.id || 'call_' + input.length, name: call.function?.name || '', arguments: call.function?.arguments || '{}' });
      }
    } else if (message.role === 'tool' || message.role === 'function') {
      input.push({ type: 'function_call_output', call_id: message.tool_call_id || message.name || '', output: textOf(message.content) });
    }
  }
  if (!input.length) input.push({ role: 'user', content: '' });
  const out = { model: value.model, input, stream: true, store: false };
  if (instructions.length) out.instructions = instructions.join('\n\n');
  const max = value.max_completion_tokens ?? value.max_tokens;
  if (max != null) out.max_output_tokens = max;
  for (const key of ['temperature', 'top_p', 'parallel_tool_calls', 'metadata', 'user']) if (value[key] != null) out[key] = value[key];
  if (value.reasoning_effort) out.reasoning = { effort: value.reasoning_effort };
  if (value.response_format?.type === 'json_object') out.text = { format: { type: 'json_object' } };
  else if (value.response_format?.type === 'json_schema') out.text = { format: { type: 'json_schema', ...value.response_format.json_schema } };
  if (Array.isArray(value.tools)) out.tools = value.tools.map(tool => tool?.type === 'function' ? { type: 'function', ...tool.function } : tool);
  if (value.tool_choice != null) out.tool_choice = value.tool_choice?.function ? { type: 'function', name: value.tool_choice.function.name } : value.tool_choice;
  return out;
}

function outputText(response) {
  if (typeof response?.output_text === 'string') return response.output_text;
  const text = [];
  for (const item of response?.output || []) {
    if (item?.type !== 'message') continue;
    for (const part of item.content || []) if (part?.type === 'output_text') text.push(part.text || '');
  }
  return text.join('');
}

function outputCalls(response) {
  const calls = [];
  for (const item of response?.output || []) {
    if (item?.type === 'function_call') calls.push({ id: item.call_id || item.id, type: 'function', function: { name: item.name || '', arguments: item.arguments || '{}' } });
  }
  return calls;
}

async function readGeneration(upstream, metrics) {
  const value = await upstream.json();
  observe(metrics, value);
  if (metrics.failed) throw new Error('Upstream generation failed');
  return value;
}

async function consumeEvents(upstream, onEvent, metrics) {
  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  let data = [], eventName = '';
  const line = async raw => {
    const value = raw.replace(/\r$/, '');
    if (!value) {
      const name = eventName;
      eventName = '';
      if (!data.length) return;
      const payload = data.join('\n').trim();
      data = [];
      if (payload === '[DONE]') { if (metrics.hasChoices) metrics.completed = true; return; }
      let event;
      try { event = JSON.parse(payload); } catch { throw new Error('Invalid upstream event'); }
      if (name) event.type ??= name;
      observe(metrics, event, true);
      if (metrics.failed) throw new Error('Upstream generation failed');
      await onEvent(event);
    } else if (value.startsWith('event:')) {
      eventName = value.slice(6).trim();
      if (FAILED_EVENTS.has(eventName)) throw new Error('Upstream generation failed');
    } else if (value.startsWith('data:')) data.push(value.slice(5).replace(/^ /, ''));
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      if (pending.length > 4 * 1024 * 1024) throw new Error('Upstream event too large');
      let index;
      while ((index = pending.indexOf('\n')) >= 0) {
        const value = pending.slice(0, index);
        pending = pending.slice(index + 1);
        await line(value);
      }
    }
    pending += decoder.decode();
    if (pending) await line(pending);
    await line('');
    if (!metrics.completed) throw new Error('Upstream ended before completion');
  } catch (error) {
    reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

async function collectResponses(upstream, metrics) {
  let completed = null;
  let usage = null;
  let streamed = '';
  const calls = [];
  const byId = new Map();
  const onEvent = event => {
    if (event.type === 'response.output_text.delta' && event.delta) streamed += event.delta;
    else if (event.type === 'response.output_item.added' && event.item?.type === 'function_call') {
      const call = { id: event.item.call_id || event.item.id, type: 'function', function: { name: event.item.name || '', arguments: '' } };
      calls.push(call);
      if (event.item.id) byId.set(event.item.id, call);
      if (event.output_index != null) byId.set('output:' + event.output_index, call);
    } else if (event.type === 'response.function_call_arguments.delta') {
      const call = byId.get(event.item_id) || byId.get('output:' + event.output_index);
      if (call) call.function.arguments += event.delta || '';
    } else if (event.type === 'response.function_call_arguments.done') {
      const call = byId.get(event.item_id) || byId.get('output:' + event.output_index);
      if (call && event.arguments != null) call.function.arguments = event.arguments;
    } else if (event.type === 'response.completed') {
      completed = event.response;
      usage = event.response?.usage || null;
    }
  };
  if (upstreamType(upstream) === 'application/json') {
    completed = await readGeneration(upstream, metrics);
    usage = completed?.usage || null;
  } else {
    await consumeEvents(upstream, onEvent, metrics);
  }
  if (!completed) throw new Error('Upstream ended before completion');
  return { completed, usage, text: streamed || outputText(completed), calls: calls.length ? calls : outputCalls(completed) };
}

function chatCompletion(model, result) {
  const message = { role: 'assistant', content: result.text || (result.calls.length ? null : '') };
  if (result.calls.length) message.tool_calls = result.calls;
  return {
    id: result.completed?.id || 'chatcmpl-' + Date.now().toString(36),
    object: 'chat.completion', created: Math.floor(Date.now() / 1000), model,
    choices: [{ index: 0, message, finish_reason: result.calls.length ? 'tool_calls' : 'stop' }],
    usage: {
      prompt_tokens: result.usage?.input_tokens || 0,
      completion_tokens: result.usage?.output_tokens || 0,
      total_tokens: result.usage?.total_tokens || 0
    }
  };
}


function createRelay({ routes, strategy = () => 'order', port = 18947, fetchImpl = globalThis.fetch, onModelResult = null, onKeyResult = null }) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new RangeError('Invalid relay port');
  const cursors = new Map();
  const active = new Set();
  let server, token;
  let requests = 0, failed = 0, lastMs = null;
  let modelCount = 0, modelMs = 0, lastModelMs = null;
  const emptyUsage = { reported: 0, totalTokens: null, inputTokens: null, outputTokens: null };
  const usage = { ...emptyUsage };

  function recordModel(ms, sample) {
    modelCount++;
    modelMs += ms;
    lastModelMs = ms;
    if (!sample) return;
    for (const key of ['totalTokens', 'inputTokens', 'outputTokens']) {
      const previous = usage.reported ? usage[key] : 0;
      usage[key] = previous === null || sample[key] === null ? null : tokenCount(previous + sample[key]);
    }
    usage.reported++;
  }

  const recent = [];
  let lifecycle = Promise.resolve();

  function status() {
    const address = server?.address();
    return { running: !!address, baseUrl: address ? `http://${HOST}:${address.port}/v1` : '',
      requests, failed, active: active.size, lastMs, modelCount, lastModelMs, averageMs: modelCount ? Math.round(modelMs / modelCount) : null,
      usage: { ...usage }, recent: recent.map(item => ({ ...item })) };
  }

  function select(model, candidates) {
    const mode = strategy();
    if (mode === 'round') {
      const pos = (cursors.get(model) || 0) % candidates.length;
      cursors.set(model, pos + 1);
      return candidates[pos];
    }
    if (mode === 'latency') {
      const known = candidates.filter(candidate => Number.isFinite(candidate.latencyMs));
      return known.length ? known.reduce((a, b) => b.latencyMs < a.latencyMs ? b : a) : candidates[0];
    }
    return candidates[0];
  }

  const preferredResponses = new Map();

  function headersFor(req, route, accept, codex) {
    const protocol = route.protocol || 'auto';
    const headers = protocol === 'anthropic' && !route.forceBearer ? anthropicHeaders({stream:accept === 'text/event-stream',apiKey:route.key}) : { Authorization: `Bearer ${route.key}`, 'Content-Type': 'application/json', Accept: accept };
    for (const [name, value] of Object.entries(req.headers)) {
      if ((FORWARD_HEADER.test(name) || name === 'x-codex-window-id' || name === 'x-codex-turn-metadata') && typeof value === 'string' && value.length <= 512) headers[name] = value;
    }
    if (route.clientProfile === 'claude' || protocol === 'anthropic') { headers['user-agent'] = 'claude-cli/2.1.221 (external, cli)'; headers['x-app'] = 'cli'; }
    if (codex || route.clientProfile === 'codex') {
      headers['accept-encoding'] = 'identity';
      const supplied = req.headers['user-agent'];
      headers['user-agent'] = typeof supplied === 'string' && /codex|workbuddy|claude|opencode/i.test(supplied) ? supplied : CODEX_USER_AGENT;
      if (!headers.originator) headers.originator = CODEX_ORIGINATOR;
    }
    return headers;
  }

  async function postUpstream(route, path, body, headers, signal, req, input) {
    let outgoingBody = body;
    let outgoingHeaders = headers;
    if (route.turnGuard?.enabled && typeof body === 'string') {
      let parsed;
      try { parsed = JSON.parse(body); } catch {}
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const guarded = applyTurnGuard(route,path,parsed,req?.headers || {});
        if (guarded.body !== parsed || Object.keys(guarded.headers).length) {
          outgoingBody = JSON.stringify(guarded.body);
          outgoingHeaders = {...headers,...guarded.headers};
        }
      }
    }
    input.beginAttempt(route, path);
    return fetchImpl(route.base + path, { method: 'POST', redirect: 'error', signal, body:outgoingBody, headers:outgoingHeaders });
  }

  function upstreamFailure(upstream) {
    const error = new Error('Upstream request failed');
    error.status = upstream.status >= 400 && upstream.status <= 599 ? upstream.status : 502;
    error.retryAfter = upstream.headers?.get?.('retry-after') || null;
    return error;
  }

  async function streamChat(upstream, res, model, includeUsage, signal, metrics) {
    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.flushHeaders();
    const id = 'chatcmpl-' + Date.now().toString(36);
    const created = Math.floor(Date.now() / 1000);
    let started = false;
    let finished = false;
    let text = '';
    let nextCall = 0;
    const callMap = new Map();
    const write = async value => {
      if (res.destroyed || res.writableEnded) throw new Error('Client disconnected');
      if (!res.write(value)) await once(res, 'drain', { signal });
    };
    const frame = value => write('data: ' + JSON.stringify(value) + '\n\n');
    const chunk = (delta, reason = null) => frame({
      id, object: 'chat.completion.chunk', created, model,
      choices: [{ index: 0, delta, finish_reason: reason }]
    });
    const start = async () => {
      if (!started) { started = true; await chunk({ role: 'assistant' }); }
    };
    const finish = async response => {
      if (finished) return;
      finished = true;
      if (!started) await start();
      if (!text) {
        text = outputText(response);
        if (text) await chunk({ content: text });
      }
      await chunk({}, nextCall ? 'tool_calls' : 'stop');
      const usage = response?.usage;
      if (includeUsage && usage) await frame({
        id, object: 'chat.completion.chunk', created, model, choices: [],
        usage: { prompt_tokens: usage.input_tokens || 0, completion_tokens: usage.output_tokens || 0, total_tokens: usage.total_tokens || 0 }
      });
    };
    const onEvent = async event => {
      if (finished) return;
      if (event.type === 'response.output_text.delta' && event.delta) {
        await start();
        text += event.delta;
        await chunk({ content: event.delta });
      } else if (event.type === 'response.output_item.added' && event.item?.type === 'function_call') {
        await start();
        const index = nextCall++;
        const call = { id: event.item.call_id || event.item.id, index };
        if (event.item.id) callMap.set(event.item.id, call);
        if (event.output_index != null) callMap.set('output:' + event.output_index, call);
        await chunk({ tool_calls: [{ index, id: call.id, type: 'function', function: { name: event.item.name || '', arguments: '' } }] });
      } else if (event.type === 'response.function_call_arguments.delta') {
        const call = callMap.get(event.item_id) || callMap.get('output:' + event.output_index);
        if (call) await chunk({ tool_calls: [{ index: call.index, function: { arguments: event.delta || '' } }] });
      } else if (event.type === 'response.completed') {
        await finish(event.response);
      }
    };
    try {
      if (upstreamType(upstream) === 'application/json') {
        await finish(await readGeneration(upstream, metrics));
      } else {
        await consumeEvents(upstream, onEvent, metrics);
        if (!finished) throw new Error('Upstream ended before completion');
      }
      res.end('data: [DONE]\n\n');
    } catch (error) {
      metrics.failed = true;
      if (res.destroyed || res.writableEnded) return;
      try {
        await frame({ error: { type: 'relay_error', message: 'Upstream request failed' } });
        await write('data: [DONE]\n\n');
      } catch { /* Client already disconnected. */ }
      res.end();
    }
  }

  async function anthropicMessages(route, req, input, res, signal) {
    const request = anthropicToChatRequest(input.value);
    const trimmed = applyContextPolicy(route, request, 'chat');
    const upstream = await postUpstream(route, '/messages', JSON.stringify(chatToAnthropic(trimmed)),
      headersFor(req, route, input.stream ? 'text/event-stream' : 'application/json', false), signal, req, input);
    if (!usable(upstream)) { const error = upstreamFailure(upstream); await discard(upstream); throw error; }
    if (input.stream) return forward(res, upstream, signal, input.metrics);
    const value = await readGeneration(upstream, input.metrics);
    const chat = anthropicToChat(value, request.model);
    sendJson(res, 200, chatToAnthropicResponse(chat, request.model));
  }

  async function forwardChatAsAnthropic(upstream, res, signal, metrics, model) {
    const transformer = chatSseToAnthropicEvents();
    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.flushHeaders();
    const write = async value => { if (res.destroyed || res.writableEnded) throw new Error('Client disconnected'); if (!res.write(value)) await once(res, 'drain', { signal }); };
    try {
      await consumeEvents(upstream, async event => { const out = transformer.handle(event); if (out) await write(out); }, metrics);
      const final = transformer.finish();
      if (final) await write(final);
      res.end();
    } catch (error) {
      metrics.failed = true;
      if (res.destroyed || res.writableEnded) return;
      try { await write('event: error\ndata: ' + JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'Upstream request failed' } }) + '\n\n'); } catch { /* Client already disconnected. */ }
      res.end();
    }
  }

  async function anthropicInboundChatUpstream(route, req, input, res, signal) {
    const chatRequest = applyContextPolicy(route, anthropicToChatRequest(input.value), 'chat');
    const upstream = await postUpstream(route, '/chat/completions', JSON.stringify(chatRequest),
      headersFor(req, route, input.stream ? 'text/event-stream' : 'application/json', false), signal, req, input);
    if (!usable(upstream)) { const error = upstreamFailure(upstream); await discard(upstream); throw error; }
    if (input.stream) return forwardChatAsAnthropic(upstream, res, signal, input.metrics, chatRequest.model);
    const value = await readGeneration(upstream, input.metrics);
    sendJson(res, 200, chatToAnthropicResponse(value, chatRequest.model));
  }

  async function forwardAnthropicAsChat(upstream, res, signal, metrics) {
    const transformer = anthropicSseToChatEvents();
    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.flushHeaders();
    const write = async value => { if (res.destroyed || res.writableEnded) throw new Error('Client disconnected'); if (!res.write(value)) await once(res, 'drain', { signal }); };
    try {
      let final;
      await consumeEvents(upstream, async event => {
        const out = transformer.handle(event);
        if (transformer.state.stopped) final = out;
        else if (out) await write(out);
      }, metrics);
      res.end(final);
    } catch (error) {
      metrics.failed = true;
      if (res.destroyed || res.writableEnded) return;
      try { await write('data: ' + JSON.stringify({ error: { type: 'relay_error', message: 'Upstream request failed' } }) + '\n\n'); await write('data: [DONE]\n\n'); } catch { /* Client already disconnected. */ }
      res.end();
    }
  }

  async function anthropicUpstreamChat(route, req, input, res, signal) {
    const chatRequest = applyContextPolicy(route, input.value, 'chat');
    const anthropicRequest = chatToAnthropic(chatRequest);
    const upstream = await postUpstream(route, '/messages', JSON.stringify(anthropicRequest),
      headersFor(req, route, input.stream ? 'text/event-stream' : 'application/json', false), signal, req, input);
    if (!usable(upstream)) { const error = upstreamFailure(upstream); await discard(upstream); throw error; }
    if (input.stream) return forwardAnthropicAsChat(upstream, res, signal, input.metrics);
    const value = await readGeneration(upstream, input.metrics);
    sendJson(res, 200, anthropicToChat(value, chatRequest.model));
  }

  async function forwardAnthropicAsResponses(upstream, res, signal, metrics) {
    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.flushHeaders();
    const id = 'resp_' + Date.now().toString(36);
    const created = Math.floor(Date.now() / 1000);
    let started = false, text = '', calls = [], nextCall = 0;
    const write = async value => { if (res.destroyed || res.writableEnded) throw new Error('Client disconnected'); if (!res.write(value)) await once(res, 'drain', { signal }); };
    const frame = value => write('data: ' + JSON.stringify(value) + '\n\n');
    const startedEvent = async () => { if (!started) { started = true; await frame({ type: 'response.created', response: { id, object: 'response', created_at: created, status: 'in_progress', output: [] } }); } };
    try {
      await consumeEvents(upstream, async event => {
        if (event.type === 'message_start') { await startedEvent(); return; }
        if (event.type === 'content_block_delta') {
          if (event.delta?.type === 'text_delta' && event.delta.text) { await startedEvent(); text += event.delta.text; await frame({ type: 'response.output_text.delta', item_id: id, output_index: 0, delta: event.delta.text }); }
          else if (event.delta?.type === 'input_json_delta') { await startedEvent(); const index = nextCall++; calls[index] = calls[index] || { id: 'call_' + index, name: '', arguments: '' }; calls[index].arguments += event.delta.partial_json || ''; await frame({ type: 'response.function_call_arguments.delta', item_id: calls[index].id, output_index: index + 1, delta: event.delta.partial_json || '' }); }
        } else if (event.type === 'content_block_start' && event.content_block?.type === 'tool_use') { await startedEvent(); calls[nextCall++] = { id: event.content_block.id, name: event.content_block.name, arguments: '' }; await frame({ type: 'response.output_item.added', output_index: nextCall, item: { type: 'function_call', id: event.content_block.id, call_id: event.content_block.id, name: event.content_block.name, arguments: '', status: 'in_progress' } }); }
      }, metrics);
      const { usage } = metrics;
      await frame({ type: 'response.completed', response: { id, object: 'response', created_at: created, status: 'completed', output: [], output_text: text, usage: { input_tokens: usage?.inputTokens ?? 0, output_tokens: usage?.outputTokens ?? 0, total_tokens: usage?.totalTokens ?? 0 } } });
      res.end();
    } catch (error) {
      metrics.failed = true;
      if (res.destroyed || res.writableEnded) return;
      try { await write('data: ' + JSON.stringify({ type: 'error', error: { message: 'Upstream request failed' } }) + '\n\n'); } catch { /* Client already disconnected. */ }
      res.end();
    }
  }

  async function anthropicUpstreamResponses(route, req, input, res, signal) {
    const chatRequest = applyContextPolicy(route, responsesToChatRequest(input.value), 'chat');
    const anthropicRequest = chatToAnthropic(chatRequest);
    const upstream = await postUpstream(route, '/messages', JSON.stringify(anthropicRequest),
      headersFor(req, route, input.stream ? 'text/event-stream' : 'application/json', false), signal, req, input);
    if (!usable(upstream)) { const error = upstreamFailure(upstream); await discard(upstream); throw error; }
    if (input.stream) return forwardAnthropicAsResponses(upstream, res, signal, input.metrics);
    const value = await readGeneration(upstream, input.metrics);
    const chat = anthropicToChat(value, chatRequest.model);
    sendJson(res, 200, chatToResponsesResponse(chat, chatRequest.model));
  }

  async function codexChat(route, req, input, res, signal) {
    const payload = chatToResponses(input.value);
    const upstream = await postUpstream(route, '/responses', JSON.stringify(payload), headersFor(req, route, 'text/event-stream', true), signal, req, input);
    if (!usable(upstream)) {
      const error = upstreamFailure(upstream);
      await discard(upstream);
      throw error;
    }
    if (input.stream) return streamChat(upstream, res, payload.model, input.value?.stream_options?.include_usage === true, signal, input.metrics);
    const result = await collectResponses(upstream, input.metrics);
    sendJson(res, 200, chatCompletion(payload.model, result));
  }

  async function codexResponses(route, req, input, res, signal) {
    if (!input.value || typeof input.value !== 'object' || Array.isArray(input.value)) {
      const error = new Error('Invalid request');
      error.status = 400;
      throw error;
    }
    const payload = { ...input.value, stream: true, store: false };
    const upstream = await postUpstream(route, '/responses', JSON.stringify(payload), headersFor(req, route, 'text/event-stream', true), signal, req, input);
    if (!usable(upstream)) {
      const error = upstreamFailure(upstream);
      await discard(upstream);
      throw error;
    }
    if (input.stream) return forward(res, upstream, signal, input.metrics);
    const result = await collectResponses(upstream, input.metrics);
    sendJson(res, 200, result.completed);
  }

  function rememberResponses(base) {
    preferredResponses.set(base, true);
    if (preferredResponses.size > 200) preferredResponses.delete(preferredResponses.keys().next().value);
  }

  function applyContextPolicy(route, value, kind) {
    const policy = route.contextPolicy;
    if (!policy?.enabled) return value;
    const trimmed = kind === 'responses' ? trimResponsesInput(value, { ...policy, mode: 'safe' }) : trimChatInput(value, { ...policy, mode: 'safe' });
    if (trimmed.meta?.safe === false) {
      const error = new Error('Context exceeds configured budget and cannot be safely trimmed');
      error.status = 400;
      throw error;
    }
    return trimmed.value;
  }

  function routeError(route, error) {
    const error2 = error instanceof Error ? error : new Error('Upstream request failed');
    error2.status = Number(error2.status) >= 400 && Number(error2.status) <= 599 ? Number(error2.status) : 502;
    return error2;
  }

  async function handleChat(route, req, input, res, signal) {
    input.value = applyContextPolicy(route, input.value, 'chat');
    input.body = JSON.stringify(input.value);
    if (codexHost(route.base) || preferredResponses.has(route.base)) {
      try {
        await codexChat(route, req, input, res, signal);
        rememberResponses(route.base);
        return;
      } catch (error) {
        preferredResponses.delete(route.base);
        if (signal.aborted) throw error;
        throw routeError(route, error);
      }
    }
    let upstream;
    try {
      upstream = await postUpstream(route, '/chat/completions', input.body,
        headersFor(req, route, input.stream ? 'text/event-stream' : 'application/json', false), signal, req, input);
    } catch (error) {
      if (signal.aborted) throw error;
      throw routeError(route, error);
    }
    if (usable(upstream)) {
      preferredResponses.delete(route.base);
      return forward(res, upstream, signal, input.metrics);
    }
    const status = upstream.status;
    const fallback = await compatibilityRefusal(upstream);
    await discard(upstream);
    if (fallback) {
      input.reportFailure(status);
      try {
        await codexChat(route, req, input, res, signal);
        rememberResponses(route.base);
        return;
      } catch (fallbackError) {
        throw routeError(route, fallbackError);
      }
    }
    const error = upstreamFailure(upstream);
    error.status = status >= 400 && status <= 599 ? status : 502;
    throw error;
  }

  async function handleResponses(route, req, input, res, signal) {
    input.value = applyContextPolicy(route, input.value, 'responses');
    input.body = JSON.stringify(input.value);
    if (codexHost(route.base) || preferredResponses.has(route.base)) {
      try { return await codexResponses(route, req, input, res, signal); }
      catch (error) {
        preferredResponses.delete(route.base);
        if (signal.aborted) throw error;
        throw routeError(route, error);
      }
    }
    let upstream;
    try {
      upstream = await postUpstream(route, '/responses', input.body,
        headersFor(req, route, input.stream ? 'text/event-stream' : 'application/json', false), signal, req, input);
    } catch (error) {
      if (signal.aborted) throw error;
      throw routeError(route, error);
    }
    if (usable(upstream)) return forward(res, upstream, signal, input.metrics);
    const status = upstream.status;
    const fallback = await compatibilityRefusal(upstream);
    await discard(upstream);
    if (fallback) {
      input.reportFailure(status);
      try {
        const result = await codexResponses(route, req, input, res, signal);
        rememberResponses(route.base);
        return result;
      } catch (fallbackError) {
        throw routeError(route, fallbackError);
      }
    }
    const error = upstreamFailure(upstream);
    error.status = status >= 400 && status <= 599 ? status : 502;
    throw error;
  }

  function asKey(route) {
    return { id: route.keyId || route.accountId || route.siteId, priority: route.priority ?? 0, weight: route.weight ?? 1,
      latencyMs: route.latencyMs ?? Infinity, protocol: route.protocol || 'auto', clientProfile: route.clientProfile || 'native',
      models: route.models || [], cooldownUntil: route.cooldownUntil || 0, enabled: true, routed: true, invalid: false };
  }

  function orderCandidates(model, candidates) {
    const now = Date.now();
    const available = candidates.filter(route => route.cooldownUntil <= now).map(route => ({ route, key: asKey(route) }));
    if (!available.length) return [];
    const cursor = cursors.get(model) || 0;
    const configuredStrategy = strategy();
    const routeStrategy = configuredStrategy && configuredStrategy !== 'inherit'
      ? configuredStrategy
      : available[0].route.strategy || 'order';
    const primary = pickKey(available.map(item => item.key), routeStrategy, cursor);
    const primaryProvider = primary?.id ? available.find(item => item.key.id === primary.id).route.providerId : available[0].route.providerId;
    const primaryAllowCross = available.find(item => item.key.id === (primary?.id || ''))?.route.allowCrossProviderFallback === true;
    const pickedId = primary?.id;
    const same = available.filter(item => item.route.providerId === primaryProvider && item.key.id !== pickedId);
    const rest = available.filter(item => item.route.providerId !== primaryProvider);
    const orderedRoutes = primary ? [available.find(item => item.key.id === primary.id).route, ...same.map(item => item.route)] : available.map(item => item.route);
    if (cursor < 100000) cursors.set(model, cursor + 1);
    const list = primaryAllowCross ? [...orderedRoutes, ...rest.map(item => item.route)] : orderedRoutes;
    return list;
  }

  async function dispatchRoute(route, req, input, res, signal, suffix) {
    const original = input.originalValue || input.value;
    const upstreamModel = Object.hasOwn(route.modelMap, original.model) ? route.modelMap[original.model] : null;
    input.value = upstreamModel ? {...original, model:upstreamModel} : original;
    if (suffix === '/chat/completions') {
      if (route.protocol === 'anthropic') return await anthropicUpstreamChat(route, req, input, res, signal);
      return await handleChat(route, req, input, res, signal);
    }
    if (suffix === '/messages') {
      if (route.protocol === 'anthropic') return await anthropicMessages(route, req, input, res, signal);
      return await anthropicInboundChatUpstream(route, req, input, res, signal);
    }
    if (route.protocol === 'anthropic') return await anthropicUpstreamResponses(route, req, input, res, signal);
    return await handleResponses(route, req, input, res, signal);
  }

  async function handle(req, res) {
    requests++;
    const started = performance.now();
    const controller = new AbortController();
    const { signal } = controller;
    let timer;
    const requestId = randomUUID();
    let requestModel = '';
    let requestRoute = null;
    let finished = false;
    let metrics = null;
    let requestAttempts = 0;
    function reportKey(result) {
      if (!metrics || metrics.reported) return;
      metrics.reported = true;
      if (typeof onKeyResult !== 'function') return;
      const route = requestRoute;
      result.latencyMs = Math.round(performance.now() - metrics.started);
      Promise.resolve().then(() => onKeyResult(route, result)).catch(() => {});
    }
    function reportFailure(status, retryAfter) {
      const classification = classifyFailure(status, { retryAfter });
      if (status === 499) classification.kind = 'aborted';
      reportKey({ ok: false, status, retryAfter, classification });
      return classification;
    }
    function finish() {
      if (finished) return;
      finished = true;
      active.delete(finish);
      clearTimeout(timer);
      lastMs = Math.round(performance.now() - started);
      const succeeded = res.writableFinished && res.statusCode < 400 && !signal.aborted && !metrics?.failed;
      const item = { requestId, at: new Date().toISOString(), method: req.method,
        path: req.url === '/v1/models' || POST_PATHS.has(req.url) ? req.url : '/other',
        model: requestModel, status: res.statusCode || 0, ok: succeeded, ms: lastMs,
        siteName: requestRoute?.siteName || '', accountName: requestRoute?.accountName || '', keyId:requestRoute?.keyId||'', attempts:requestAttempts };
      if (!succeeded) {
        failed++;
        reportFailure(!res.writableFinished ? 499 : res.statusCode >= 400 ? res.statusCode : 502);
      }
      else if (req.method === 'POST' && POST_PATHS.has(req.url)) {
        recordModel(lastMs, metrics.usage);
        if (metrics.usage) {
          item.tokens = metrics.usage.totalTokens;
          item.inputTokens = metrics.usage.inputTokens;
          item.outputTokens = metrics.usage.outputTokens;
        }
        if (typeof onModelResult === 'function' && requestModel && requestRoute) {
          const { secretRef, ...route } = requestRoute;
          const latencyMs = Math.round(performance.now() - metrics.started);
          Promise.resolve().then(() => onModelResult(requestModel, latencyMs, succeeded, route)).catch(() => {});
        }
        reportKey({ ok: true, usage: metrics.usage, classification: { kind: 'ok' } });
      }
      recent.unshift(item);
      if (recent.length > 30) recent.length = 30;
      if (!res.writableFinished) controller.abort();
    }
    function deadline(ms, code) {
      clearTimeout(timer);
      timer = setTimeout(() => {
        reportFailure(code);
        controller.abort();
        fail(res, code, 'Request timed out');
      }, ms);
    }
    active.add(finish);
    res.once('finish', finish);
    res.once('close', finish);
    res.on('error', () => res.destroy());
    req.on('error', () => res.destroy());
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Request-Id', requestId);
    try {
      if (!authorized(req, token)) return fail(res, 401, 'Invalid relay token');
      const listing = req.method === 'GET' && req.url === '/v1/models';
      const suffix = req.method === 'POST' && POST_PATHS.get(req.url);
      if (!listing && !suffix) return fail(res, 404, 'Endpoint not found');
      if (listing && (req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0)) {
        return fail(res, 400, 'Unexpected request body');
      }
      let input;
      if (!listing) {
        deadline(INPUT_MS, 408);
        if (req.headers.expect) res.writeContinue();
        input = await readInput(req);
        if (signal.aborted) return;
        if (input.tooLarge) return fail(res, 413, 'Request too large');
        if (typeof input.model !== 'string' || !input.model.trim()) return fail(res, 400, 'Expected JSON with a model');
      }
      deadline(UPSTREAM_MS, 504);
      const configured = await routes();
      if (signal.aborted) return;
      const index = modelIndex(configured, token);
      for (const model of cursors.keys()) if (!index.has(model)) cursors.delete(model);
      if (listing) {
        const data = Array.from(index.keys(), id => ({ id, object: 'model', created: 0, owned_by: 'local' }));
        return sendJson(res, 200, { object: 'list', data });
      }
      const candidates = index.get(input.model);
      if (!candidates) return fail(res, 404, 'Model not found');
      requestModel = input.model.slice(0, 200).replace(/[\r\n\x00-\x1f]/g, '');
      input.beginAttempt = (route, path) => {
        if (signal.aborted || res.headersSent || res.destroyed || finished) throw new Error('Request already closed');
        requestRoute = route;
        requestAttempts++;
        metrics = { path, started: performance.now(), failed: false, usage: null, reported: false };
        input.metrics = metrics;
      };
      input.reportFailure = reportFailure;
      input.originalValue = input.value;
      input.originalBody = input.body;
      const ordered = orderCandidates(input.model, candidates);
      if (!ordered.length) return fail(res, 404, 'Model not found');
      let lastError = null;
      let lastStatus = 502;
      for (let attempt = 0; attempt < Math.min(ordered.length, 3); attempt += 1) {
        const route = ordered[attempt];
        try {
          await dispatchRoute(route, req, input, res, signal, suffix);
          return;
        } catch (error) {
          if (signal.aborted || res.destroyed || finished) break;
          const status = Number(error.status) >= 400 && Number(error.status) <= 599 ? Number(error.status) : 502;
          lastStatus = status;
          lastError = error;
          const classification = reportFailure(status, error.retryAfter);
          if (res.headersSent || res.writableEnded) break;
          const canRetry = status === 401 || classification.kind === 'cooldown' || (classification.kind === 'transient' && route.retryServerErrors === true);
          if (!canRetry || attempt >= 2) break;
        }
      }
      return fail(res, lastStatus, lastError?.message || 'Upstream request failed');
    } catch {
      if (!signal.aborted) fail(res, 502, 'Upstream request failed');
    }
  }

  function serialize(operation) {
    const result = lifecycle.then(operation);
    lifecycle = result.catch(() => {});
    return result;
  }

  function start(secret) {
    return serialize(async () => {
      if (!validToken(secret)) throw new TypeError('Invalid relay token');
      if (server) {
        if (!token.equals(Buffer.from(secret))) throw new Error('Relay already running');
        return status();
      }
      const listener = http.createServer({ headersTimeout: 10000, requestTimeout: INPUT_MS }, handle);
      listener.on('checkContinue', handle);
      listener.on('checkExpectation', (req, res) => {
        res.writeHead(417, { Connection: 'close', 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: { type: 'relay_error', message: 'Unsupported Expect header' } }));
      });
      listener.listen(port, HOST);
      await once(listener, 'listening');
      requests = failed = modelCount = modelMs = 0;
      recent.length = 0;
      lastMs = lastModelMs = null;
      Object.assign(usage, emptyUsage);
      server = listener;
      token = Buffer.from(secret);
      return status();
    });
  }

  function stop() {
    return serialize(async () => {
      if (!server) return;
      const closed = new Promise(resolve => server.close(resolve));
      for (const finish of active) finish();
      server.closeAllConnections();
      token.fill(0);
      token = server = undefined;
      cursors.clear();
      preferredResponses.clear();
      await closed;
    });
  }

  return { start, stop, status };
}

module.exports = { createRelay };
