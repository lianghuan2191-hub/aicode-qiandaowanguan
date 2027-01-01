'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {createRelay} = require('../src/runtime/relay.js');

test('relay reports upstream usage and invokes route latency callback', async () => {
  let observed;
  const relay = createRelay({
    port: 0,
    routes: async () => [{siteId:'site',accountId:'account',siteName:'Demo Site',accountName:'Main Account',base:'https://upstream.test/v1',key:'upstream-key',models:['gpt-test'],latencyMs:Infinity}],
    onModelResult: async (model, ms, ok, route) => { observed = {model,ms,ok,route}; },
    fetchImpl: async () => new Response(JSON.stringify({id:'r1',choices:[{message:{role:'assistant',content:'ok'},finish_reason:'stop'}],usage:{prompt_tokens:2,completion_tokens:3,total_tokens:5}}), {status:200,headers:{'content-type':'application/json'}})
  });
  try {
    const started=await relay.start('local-key');
    const response=await fetch(started.baseUrl+'/chat/completions',{method:'POST',headers:{authorization:'Bearer local-key','content-type':'application/json'},body:JSON.stringify({model:'gpt-test',messages:[{role:'user',content:'x'}]})});
    assert.equal(response.status,200);
    const requestId=response.headers.get('x-request-id');
    assert.match(requestId,/^[0-9a-f-]{36}$/);
    await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal(relay.status().usage.totalTokens,5);
    assert.equal(relay.status().recent[0].requestId,requestId);
    assert.equal(relay.status().recent[0].siteName,'Demo Site');
    assert.equal(relay.status().recent[0].accountName,'Main Account');
    assert.equal(relay.status().recent[0].inputTokens,2);
    assert.equal(relay.status().recent[0].outputTokens,3);
    assert.equal(observed.model,'gpt-test');
    assert.equal(observed.ok,true);
    assert.equal(observed.route.siteId,'site');
    assert.equal(observed.route.accountId,'account');
  } finally { await relay.stop(); }
});

test('relay keeps supplier-prefixed model routes separate and forwards the upstream model name',async()=>{
  const requests=[];
  const relay=createRelay({
    port:0,
    routes:async()=>[
      {siteId:'one',providerId:'one',siteName:'Provider One',accountId:'one',keyId:'k1',base:'https://one.test/v1',key:'key-one',models:['Provider One/gpt-test'],modelMap:{'Provider One/gpt-test':'gpt-test'}},
      {siteId:'two',providerId:'two',siteName:'Provider Two',accountId:'two',keyId:'k2',base:'https://two.test/v1',key:'key-two',models:['Provider Two/gpt-test'],modelMap:{'Provider Two/gpt-test':'gpt-test'}}
    ],
    fetchImpl:async(url,options)=>{
      requests.push({url,body:JSON.parse(options.body),authorization:options.headers.Authorization});
      return new Response(JSON.stringify({id:'r1',model:'gpt-test',choices:[{message:{role:'assistant',content:'ok'},finish_reason:'stop'}]}),{status:200,headers:{'content-type':'application/json'}});
    }
  });
  try{
    const started=await relay.start('local-key');
    const listing=await fetch(started.baseUrl+'/models',{headers:{authorization:'Bearer local-key'}});
    assert.deepEqual((await listing.json()).data.map(model=>model.id),['Provider One/gpt-test','Provider Two/gpt-test']);
    const response=await fetch(started.baseUrl+'/chat/completions',{method:'POST',headers:{authorization:'Bearer local-key','content-type':'application/json'},body:JSON.stringify({model:'Provider Two/gpt-test',messages:[{role:'user',content:'x'}]})});
    assert.equal(response.status,200);
    assert.equal(requests.length,1);
    assert.equal(requests[0].url,'https://two.test/v1/chat/completions');
    assert.equal(requests[0].body.model,'gpt-test');
    assert.equal(requests[0].authorization,'Bearer key-two');
  }finally{await relay.stop();}
});

test('relay maps supplier-prefixed model names before converting to Anthropic',async()=>{
  let request;
  const relay=createRelay({
    port:0,
    routes:async()=>[{siteId:'one',providerId:'one',siteName:'Provider One',accountId:'one',keyId:'k1',base:'https://one.test/v1',key:'key-one',models:['Provider One/claude-test'],modelMap:{'Provider One/claude-test':'claude-test'},protocol:'anthropic'}],
    fetchImpl:async(url,options)=>{
      request={url,body:JSON.parse(options.body)};
      return new Response(JSON.stringify({id:'msg_1',type:'message',role:'assistant',model:'claude-test',content:[{type:'text',text:'ok'}],stop_reason:'end_turn',usage:{input_tokens:1,output_tokens:1}}),{status:200,headers:{'content-type':'application/json'}});
    }
  });
  try{
    const started=await relay.start('local-key');
    const response=await fetch(started.baseUrl+'/chat/completions',{method:'POST',headers:{authorization:'Bearer local-key','content-type':'application/json'},body:JSON.stringify({model:'Provider One/claude-test',messages:[{role:'user',content:'x'}]})});
    assert.equal(response.status,200);
    assert.equal(request.url,'https://one.test/v1/messages');
    assert.equal(request.body.model,'claude-test');
  }finally{await relay.stop();}
});

test('relay retries same-provider key on 401 and reports failure to key pool', async () => {
  const results = [];
  let calls = 0;
  const relay = createRelay({
    port: 0,
    routes: async () => [{siteId:'site',providerId:'site',accountId:'a1',keyId:'k1',siteName:'Demo',accountName:'A1',base:'https://up.test/v1',key:'key-a',models:['m'],latencyMs:Infinity,strategy:'order'},{siteId:'site',providerId:'site',accountId:'a2',keyId:'k2',siteName:'Demo',accountName:'A2',base:'https://up.test/v1',key:'key-b',models:['m'],latencyMs:Infinity,strategy:'order'}],
    onKeyResult: async (route, result) => { results.push({ keyId: route.keyId, ok: result.ok, status: result.status }); },
    fetchImpl: async (url, options) => {
      calls += 1;
      if (calls === 1) return new Response(JSON.stringify({error:'unauthorized'}), {status:401,headers:{'content-type':'application/json'}});
      return new Response(JSON.stringify({id:'r1',choices:[{message:{role:'assistant',content:'ok'},finish_reason:'stop'}],usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2}}), {status:200,headers:{'content-type':'application/json'}});
    }
  });
  try {
    const started = await relay.start('local-key');
    const response = await fetch(started.baseUrl+'/chat/completions',{method:'POST',headers:{authorization:'Bearer local-key','content-type':'application/json'},body:JSON.stringify({model:'m',messages:[{role:'user',content:'x'}]})});
    assert.equal(response.status,200);
    const body = await response.json();
    assert.equal(body.choices[0].message.content,'ok');
    assert.equal(calls,2);
    assert.deepEqual(results.map(r=>[r.keyId,r.ok,r.status]),[['k1',false,401],['k2',true,undefined]]);
    assert.equal(relay.status().recent[0].keyId,'k2');
    assert.equal(relay.status().recent[0].attempts,2);
  } finally { await relay.stop(); }
});

test('relay global route strategy overrides per-route strategy', async () => {
  const requests=[];
  const relay=createRelay({
    port:0,
    strategy:()=> 'round',
    routes:async()=>[
      {siteId:'site',providerId:'site',accountId:'a1',keyId:'k1',base:'https://up.test/v1',key:'key-a',models:['m'],strategy:'priority',priority:0},
      {siteId:'site',providerId:'site',accountId:'a2',keyId:'k2',base:'https://up.test/v1',key:'key-b',models:['m'],strategy:'priority',priority:100}
    ],
    fetchImpl:async(url,options)=>{
      requests.push(options.headers.Authorization);
      return new Response(JSON.stringify({id:'r1',choices:[{message:{role:'assistant',content:'ok'},finish_reason:'stop'}]}),{status:200,headers:{'content-type':'application/json'}});
    }
  });
  try{
    const started=await relay.start('local-key');
    for(let i=0;i<2;i++){
      const response=await fetch(started.baseUrl+'/chat/completions',{method:'POST',headers:{authorization:'Bearer local-key','content-type':'application/json'},body:JSON.stringify({model:'m',messages:[{role:'user',content:'x'}]})});
      assert.equal(response.status,200);
      await response.text();
    }
    assert.deepEqual(requests,['Bearer key-a','Bearer key-b']);
  }finally{await relay.stop();}
});

test('relay inherit strategy uses the route strategy when no global override is set', async () => {
  let authorization='';
  const relay=createRelay({
    port:0,
    strategy:()=> 'inherit',
    routes:async()=>[
      {siteId:'site',providerId:'site',accountId:'a1',keyId:'k1',base:'https://up.test/v1',key:'key-a',models:['m'],strategy:'priority',priority:100},
      {siteId:'site',providerId:'site',accountId:'a2',keyId:'k2',base:'https://up.test/v1',key:'key-b',models:['m'],strategy:'priority',priority:0}
    ],
    fetchImpl:async(url,options)=>{
      authorization=options.headers.Authorization;
      return new Response(JSON.stringify({id:'r1',choices:[{message:{role:'assistant',content:'ok'},finish_reason:'stop'}]}),{status:200,headers:{'content-type':'application/json'}});
    }
  });
  try{
    const started=await relay.start('local-key');
    const response=await fetch(started.baseUrl+'/chat/completions',{method:'POST',headers:{authorization:'Bearer local-key','content-type':'application/json'},body:JSON.stringify({model:'m',messages:[{role:'user',content:'x'}]})});
    assert.equal(response.status,200);
    await response.text();
    assert.equal(authorization,'Bearer key-b');
  }finally{await relay.stop();}
});

test('relay applies site turn guard before upstream and forwards rotated session headers',async()=>{
  let forwarded;
  const relay=createRelay({
    port:0,
    routes:async()=>[{siteId:'site',providerId:'site',accountId:'a1',keyId:'k1',siteName:'Demo',accountName:'A1',base:'https://up.test/v1',key:'key-a',models:['m'],turnGuard:{enabled:true,mode:'calls',rotateTurns:15,callFoldEnabled:false,callFoldMaxTurns:80,callFoldKeepTurns:20,callTokenBudget:240000,maxDigestChars:18000}}],
    fetchImpl:async(url,options)=>{
      forwarded={headers:options.headers,body:JSON.parse(options.body)};
      return new Response(JSON.stringify({id:'r1',choices:[{message:{role:'assistant',content:'ok'},finish_reason:'stop'}]}),{status:200,headers:{'content-type':'application/json'}});
    }
  });
  try{
    const started=await relay.start('local-key');
    const messages=[];
    for(let i=0;i<31;i++)messages.push({role:'user',content:`user ${i}`},{role:'assistant',content:`assistant ${i}`});
    const response=await fetch(started.baseUrl+'/chat/completions',{method:'POST',headers:{authorization:'Bearer local-key','content-type':'application/json','thread-id':'thread-seed'},body:JSON.stringify({model:'m',messages})});
    assert.equal(response.status,200);
    await response.text();
    assert.match(forwarded.body.prompt_cache_key,/^[0-9a-f-]{36}$/i);
    assert.equal(forwarded.headers['thread-id'],forwarded.body.prompt_cache_key);
    assert.equal(forwarded.body.client_metadata.turn_guard_seed,'site|thread-seed');
  }finally{await relay.stop();}
});

test('relay uses Authorization Bearer for explicitly reused login tokens even with Anthropic protocol', async () => {
  let upstreamHeaders;
  const relay = createRelay({
    port: 0,
    routes: async () => [{siteId:'site',accountId:'account',keyId:'login',base:'https://upstream.test/v1',key:'web-login-token',models:['m'],protocol:'anthropic',forceBearer:true}],
    fetchImpl: async (url, options) => {
      upstreamHeaders = options.headers;
      return new Response(JSON.stringify({id:'msg_1',type:'message',role:'assistant',model:'m',content:[{type:'text',text:'ok'}],stop_reason:'end_turn',usage:{input_tokens:1,output_tokens:1}}), {status:200,headers:{'content-type':'application/json'}});
    }
  });
  try {
    const started=await relay.start('local-key');
    const response=await fetch(started.baseUrl+'/chat/completions',{method:'POST',headers:{authorization:'Bearer local-key','content-type':'application/json'},body:JSON.stringify({model:'m',messages:[{role:'user',content:'x'}]})});
    assert.equal(response.status,200);
    assert.equal(upstreamHeaders.Authorization,'Bearer web-login-token');
    assert.equal(upstreamHeaders['x-api-key'],undefined);
  } finally { await relay.stop(); }
});

test('relay respects context policy and returns 400 when trim is unsafe', async () => {
  const relay = createRelay({
    port: 0,
    routes: async () => [{siteId:'site',providerId:'site',accountId:'a1',keyId:'k1',siteName:'Demo',accountName:'A1',base:'https://up.test/v1',key:'key-a',models:['m'],latencyMs:Infinity,contextPolicy:{enabled:true,maxInputTokens:10,keepRecent:2,maxToolResultChars:500}}],
    fetchImpl: async () => new Response(JSON.stringify({id:'r1',choices:[{message:{role:'assistant',content:'ok'},finish_reason:'stop'}]}), {status:200,headers:{'content-type':'application/json'}})
  });
  try {
    const started = await relay.start('local-key');
    const response = await fetch(started.baseUrl+'/chat/completions',{method:'POST',headers:{authorization:'Bearer local-key','content-type':'application/json'},body:JSON.stringify({model:'m',messages:[{role:'user',content:'x'.repeat(5000)}]})});
    assert.equal(response.status,400);
    const body = await response.json();
    assert.match(body.error.message,/Context exceeds configured budget/i);
  } finally { await relay.stop(); }
});

test('relay converts Chat completions request and response for Anthropic upstream', async () => {
  const relay = createRelay({
    port: 0,
    routes: async () => [{siteId:'site',providerId:'site',accountId:'a1',keyId:'k1',siteName:'Demo',accountName:'A1',base:'https://up.test/v1',key:'key-a',models:['m'],latencyMs:Infinity,protocol:'anthropic',clientProfile:'native'}],
    fetchImpl: async () => new Response(JSON.stringify({id:'msg_1',type:'message',role:'assistant',model:'m',content:[{type:'text',text:'hello'}],stop_reason:'end_turn',usage:{input_tokens:1,output_tokens:2}}), {status:200,headers:{'content-type':'application/json'}})
  });
  try {
    const started = await relay.start('local-key');
    const response = await fetch(started.baseUrl+'/chat/completions',{method:'POST',headers:{authorization:'Bearer local-key','content-type':'application/json'},body:JSON.stringify({model:'m',messages:[{role:'user',content:'x'}]})});
    assert.equal(response.status,200);
    const body = await response.json();
    assert.equal(body.choices[0].message.content,'hello');
    assert.equal(body.usage.total_tokens,3);
  } finally { await relay.stop(); }
});

test('relay converts Messages request and response for Chat upstream', async () => {
  const relay = createRelay({
    port: 0,
    routes: async () => [{siteId:'site',providerId:'site',accountId:'a1',keyId:'k1',siteName:'Demo',accountName:'A1',base:'https://up.test/v1',key:'key-a',models:['m'],latencyMs:Infinity,protocol:'openai',clientProfile:'native'}],
    fetchImpl: async () => new Response(JSON.stringify({id:'r1',choices:[{message:{role:'assistant',content:'hi'},finish_reason:'stop'}],usage:{prompt_tokens:1,completion_tokens:2,total_tokens:3}}), {status:200,headers:{'content-type':'application/json'}})
  });
  try {
    const started = await relay.start('local-key');
    const response = await fetch(started.baseUrl+'/messages',{method:'POST',headers:{authorization:'Bearer local-key','content-type':'application/json'},body:JSON.stringify({model:'m',max_tokens:100,messages:[{role:'user',content:'x'}]})});
    assert.equal(response.status,200);
    const body = await response.json();
    assert.equal(body.type,'message');
    assert.equal(body.content[0].text,'hi');
    assert.equal(body.usage.input_tokens,1);
  } finally { await relay.stop(); }
});

test('relay forwards split Anthropic streaming usage to Responses clients once', async () => {
  const sse = [
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"m","usage":{"input_tokens":11}}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":7}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n'
  ].join('');
  const relay = createRelay({
    port: 0,
    routes: async () => [{siteId:'site',providerId:'site',accountId:'a1',keyId:'k1',siteName:'Demo',accountName:'A1',base:'https://up.test/v1',key:'key-a',models:['m'],latencyMs:Infinity,protocol:'anthropic',clientProfile:'native'}],
    fetchImpl: async () => new Response(sse, {status:200,headers:{'content-type':'text/event-stream'}})
  });
  try {
    const started = await relay.start('local-key');
    const response = await fetch(started.baseUrl+'/responses',{method:'POST',headers:{authorization:'Bearer local-key','content-type':'application/json'},body:JSON.stringify({model:'m',stream:true,input:'x'})});
    assert.equal(response.status,200);
    const frames = (await response.text()).split('data: ').map(frame => { try { return JSON.parse(frame); } catch { return null; } }).filter(Boolean);
    const completed = frames.filter(frame => frame.type === 'response.completed');
    assert.equal(completed.length,1);
    assert.equal(completed[0].response.output_text,'hi');
    assert.equal(completed[0].response.usage.input_tokens,11);
    assert.equal(completed[0].response.usage.output_tokens,7);
    assert.equal(completed[0].response.usage.total_tokens,18);
    await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal(relay.status().recent[0].tokens,18);
  } finally { await relay.stop(); }
});

function chatRequest(relayUrl, stream = false) {
  return fetch(relayUrl + '/chat/completions', { method: 'POST', headers: { authorization: 'Bearer local-key', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm', stream, stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'x' }] }) });
}

function sseFrames(text) {
  return text.split('\n\n').map(frame => frame.replace(/^data: /, '')).filter(Boolean).map(value => {
    try { return JSON.parse(value); } catch { return null; }
  }).filter(Boolean);
}

test('relay converts split Anthropic usage to Chat once without stale total or error frame', async () => {
  const results = [];
  const sse = [
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","model":"m","usage":{"input_tokens":11}}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":null},"usage":{"output_tokens":3}}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":7}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n'
  ].join('');
  const relay = createRelay({ port: 0,
    routes: async () => [{ siteId: 'site', accountId: 'a1', keyId: 'k1', base: 'https://up.test/v1', key: 'key-a', models: ['m'], protocol: 'anthropic' }],
    onKeyResult: async (route, result) => { results.push({ keyId: route.keyId, ...result }); },
    fetchImpl: async () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  });
  try {
    const started = await relay.start('local-key');
    const response = await chatRequest(started.baseUrl, true);
    assert.equal(response.status, 200);
    const text = await response.text();
    const frames = sseFrames(text);
    assert.equal(frames.some(frame => frame.error), false);
    assert.equal(frames.filter(frame => frame.choices?.[0]?.finish_reason).length, 1);
    const usageFrames = frames.filter(frame => frame.usage);
    assert.deepEqual(usageFrames.map(frame => frame.usage), [
      { prompt_tokens: 11, completion_tokens: 0, total_tokens: 11 },
      { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 },
      { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 }
    ]);
    assert.equal(text.match(/data: \[DONE\]/g).length, 1);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(results.map(item => [item.ok, item.usage]), [[true, { totalTokens: 18, inputTokens: 11, outputTokens: 7 }]]);
    assert.equal(relay.status().recent[0].ok, true);
    assert.equal(relay.status().recent[0].tokens, 18);
  } finally { await relay.stop(); }
});

test('relay does not retry after output has started and reports the interrupted attempt once', async () => {
  const results = [];
  let calls = 0;
  const relay = createRelay({ port: 0,
    routes: async () => [{ siteId: 'site', providerId: 'site', accountId: 'a1', keyId: 'k1', base: 'https://up.test/v1', key: 'key-a', models: ['m'] },
      { siteId: 'site', providerId: 'site', accountId: 'a2', keyId: 'k2', base: 'https://up.test/v1', key: 'key-b', models: ['m'] }],
    onKeyResult: async (route, result) => { results.push({ keyId: route.keyId, ok: result.ok, status: result.status, kind: result.classification.kind }); },
    fetchImpl: async () => {
      calls++;
      return new Response(new ReadableStream({ start(controller) {
        const encoder = new TextEncoder();
        controller.enqueue(encoder.encode('data: {"id":"r1","choices":[{"delta":{"content":"partial"}}]}\n\n'));
        controller.error(new Error('socket reset'));
      } }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
  });
  try {
    const started = await relay.start('local-key');
    const response = await chatRequest(started.baseUrl, true);
    assert.equal(response.status, 200);
    await assert.rejects(response.text());
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(calls, 1);
    assert.deepEqual(results, [{ keyId: 'k1', ok: false, status: 502, kind: 'transient' }]);
    assert.equal(relay.status().recent[0].ok, false);
    assert.equal(relay.status().recent[0].attempts, 1);
    assert.equal(relay.status().modelCount, 0);
  } finally { await relay.stop(); }
});

test('relay reports one key result per retry attempt and keeps the successful usage clean', async () => {
  const results = [];
  let calls = 0;
  const relay = createRelay({ port: 0,
    routes: async () => [{ siteId: 'site', providerId: 'site', accountId: 'a1', keyId: 'k1', base: 'https://up.test/v1', key: 'key-a', models: ['m'] },
      { siteId: 'site', providerId: 'site', accountId: 'a2', keyId: 'k2', base: 'https://up.test/v1', key: 'key-b', models: ['m'] }],
    onKeyResult: async (route, result) => { results.push({ keyId: route.keyId, ok: result.ok, status: result.status, usage: result.usage }); },
    fetchImpl: async () => {
      calls++;
      if (calls === 1) return new Response(JSON.stringify({ error: 'unauthorized', usage: { total_tokens: 99 } }), { status: 401, headers: { 'content-type': 'application/json' } });
      return new Response(JSON.stringify({ id: 'r1', choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  });
  try {
    const started = await relay.start('local-key');
    const response = await chatRequest(started.baseUrl);
    assert.equal(response.status, 200);
    await response.text();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(results, [
      { keyId: 'k1', ok: false, status: 401, usage: undefined },
      { keyId: 'k2', ok: true, status: undefined, usage: { totalTokens: 5, inputTokens: 2, outputTokens: 3 } }
    ]);
    assert.equal(relay.status().recent[0].ok, true);
    assert.equal(relay.status().recent[0].attempts, 2);
    assert.equal(relay.status().usage.totalTokens, 5);
  } finally { await relay.stop(); }
});

test('relay does not call upstream or key callback for local policy rejection, and keeps secretRef out of public data', async () => {
  const results = [];
  let calls = 0;
  let observedRoute;
  const relay = createRelay({ port: 0,
    routes: async () => [
      { siteId: 'site', providerId: 'site', accountId: 'a1', keyId: 'k1', secretRef: 'provider.site.k1.secret', base: 'https://up.test/v1', key: 'key-a', models: ['m'],
        contextPolicy: { enabled: true, maxInputTokens: 10, keepRecent: 2, maxToolResultChars: 500 } },
      { siteId: 'site', providerId: 'site', accountId: 'a2', keyId: 'k2', secretRef: 'legacy.secret.ref', base: 'https://up.test/v1', key: 'key-b', models: ['ok'] }
    ],
    onKeyResult: async (route, result) => { observedRoute = route; results.push({ ok: result.ok }); },
    fetchImpl: async () => { calls++; return new Response(JSON.stringify({ id: 'r1', choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }), { status: 200, headers: { 'content-type': 'application/json' } }); }
  });
  try {
    const started = await relay.start('local-key');
    const rejected = await fetch(started.baseUrl + '/chat/completions', { method: 'POST', headers: { authorization: 'Bearer local-key', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'x'.repeat(5000) }] }) });
    assert.equal(rejected.status, 400);
    const rejectedText = await rejected.text();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(calls, 0);
    assert.deepEqual(results, []);
    assert.equal(relay.status().recent[0].ok, false);
    assert.equal(relay.status().recent[0].attempts, 0);
    const accepted = await fetch(started.baseUrl + '/chat/completions', { method: 'POST', headers: { authorization: 'Bearer local-key', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'ok', messages: [{ role: 'user', content: 'x' }] }) });
    assert.equal(accepted.status, 200);
    const acceptedText = await accepted.text();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(observedRoute.secretRef, 'legacy.secret.ref');
    assert.equal(relay.status().recent[0].attempts, 1);
    assert.equal(rejectedText.includes('legacy.secret.ref'), false);
    assert.equal(acceptedText.includes('legacy.secret.ref'), false);
    assert.equal(JSON.stringify(relay.status()).includes('legacy.secret.ref'), false);
    assert.equal(JSON.stringify(relay.status()).includes('secretRef'), false);
  } finally { await relay.stop(); }
});

test('relay treats incomplete and explicit upstream failures as failures', async () => {
  const results = [];
  let calls = 0;
  const replies = [
    { status: 200, body: { id: 'r1', choices: [{ message: { role: 'assistant', content: 'cut' }, finish_reason: null }] } },
    { status: 200, body: { type: 'error', error: { message: 'upstream failed' } } },
    { status: 200, body: { id: 'r1', status: 'incomplete', choices: [{ message: { role: 'assistant', content: 'cut' }, finish_reason: 'stop' }] } }
  ];
  const relay = createRelay({ port: 0,
    routes: async () => [{ siteId: 'site', providerId: 'site', accountId: 'a1', keyId: 'k1', base: 'https://up.test/v1', key: 'key-a', models: ['m'] }],
    onKeyResult: async (route, result) => { results.push({ ok: result.ok, status: result.status, kind: result.classification.kind }); },
    fetchImpl: async () => {
      const reply = replies[calls++];
      return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { 'content-type': 'application/json' } });
    }
  });
  try {
    const started = await relay.start('local-key');
    for (let index = 0; index < replies.length; index++) {
      const response = await chatRequest(started.baseUrl);
      assert.ok([200, 502].includes(response.status));
      await response.text();
    }
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(calls, 3);
    assert.deepEqual(results, [
      { ok: false, status: 502, kind: 'transient' },
      { ok: false, status: 502, kind: 'transient' },
      { ok: false, status: 502, kind: 'transient' }
    ]);
    assert.equal(relay.status().modelCount, 0);
    assert.equal(relay.status().recent.every(item => item.ok === false && item.attempts === 1), true);
  } finally { await relay.stop(); }
});

test('relay reports one key result for compatibility fallback attempt and only one success overall', async () => {
  const results = [];
  let calls = 0;
  const relay = createRelay({ port: 0,
    routes: async () => [{ siteId: 'site', providerId: 'site', accountId: 'a1', keyId: 'k1', base: 'https://up.test/v1', key: 'key-a', models: ['m'], retryServerErrors: true }],
    onKeyResult: async (route, result) => { results.push({ keyId: route.keyId, ok: result.ok, status: result.status }); },
    fetchImpl: async () => {
      calls++;
      if (calls === 1) return new Response(JSON.stringify({ error: { message: 'Unknown endpoint /chat/completions' } }), { status: 404, headers: { 'content-type': 'application/json' } });
      return new Response('data: {"type":"response.completed","response":{"id":"resp1","status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"ok"}]}],"usage":{"input_tokens":4,"output_tokens":6,"total_tokens":10}}}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
  });
  try {
    const started = await relay.start('local-key');
    const response = await chatRequest(started.baseUrl);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.choices[0].message.content, 'ok');
    assert.deepEqual(body.usage, { prompt_tokens: 4, completion_tokens: 6, total_tokens: 10 });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(calls, 2);
    assert.deepEqual(results, [
      { keyId: 'k1', ok: false, status: 404 },
      { keyId: 'k1', ok: true, status: undefined }
    ]);
    assert.equal(relay.status().recent[0].ok, true);
    assert.equal(relay.status().recent[0].attempts, 2);
  } finally { await relay.stop(); }
});

test('relay reports an aborted active attempt once as aborted without counting success', async () => {
  const results = [];
  let calls = 0;
  const relay = createRelay({ port: 0,
    routes: async () => [{ siteId: 'site', providerId: 'site', accountId: 'a1', keyId: 'k1', base: 'https://up.test/v1', key: 'key-a', models: ['m'] }],
    onKeyResult: async (route, result) => { results.push({ keyId: route.keyId, ok: result.ok, status: result.status, kind: result.classification.kind, invalid: result.classification.invalid }); },
    fetchImpl: async () => {
      calls++;
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'));
      } }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
  });
  try {
    const started = await relay.start('local-key');
    const controller = new AbortController();
    const response = await fetch(started.baseUrl + '/chat/completions', { signal: controller.signal, method: 'POST', headers: { authorization: 'Bearer local-key', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', stream: true, messages: [{ role: 'user', content: 'x' }] }) });
    const reader = response.body.getReader();
    await reader.read();
    controller.abort();
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(calls, 1);
    assert.equal(results.length, 1);
    assert.equal(results.filter(item => item.kind === 'aborted').length, 1);
    assert.equal(results.find(item => item.kind === 'aborted').status, 499);
    assert.equal(results.find(item => item.kind === 'aborted').ok, false);
    assert.equal(results.find(item => item.kind === 'aborted').invalid, false);
    assert.equal(relay.status().modelCount, 0);
  } finally { await relay.stop(); }
});

test('relay treats a truncated passthrough stream as failure without retrying', async () => {
  const results = [];
  let calls = 0;
  const relay = createRelay({ port: 0,
    routes: async () => [{ siteId: 'site', providerId: 'site', accountId: 'a1', keyId: 'k1', base: 'https://up.test/v1', key: 'key-a', models: ['m'] }],
    onKeyResult: async (route, result) => { results.push({ ok: result.ok, status: result.status }); },
    fetchImpl: async () => {
      calls++;
      return new Response('data: {"type":"response.created","response":{"status":"in_progress"}}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
  });
  try {
    const started = await relay.start('local-key');
    const response = await fetch(started.baseUrl + '/responses', { method: 'POST', headers: { authorization: 'Bearer local-key', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', stream: true, input: 'x' }) });
    assert.equal(response.status, 200);
    await response.text();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(calls, 1);
    assert.deepEqual(results, [{ ok: false, status: 502 }]);
    assert.equal(relay.status().recent[0].ok, false);
    assert.equal(relay.status().modelCount, 0);
  } finally { await relay.stop(); }
});
