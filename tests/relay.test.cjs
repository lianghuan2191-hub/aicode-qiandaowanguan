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
