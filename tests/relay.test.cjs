'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {createRelay} = require('../src/runtime/relay.js');

test('relay reports upstream usage and invokes route latency callback', async () => {
  let observed;
  const relay = createRelay({
    port: 0,
    routes: async () => [{siteId:'site',accountId:'account',base:'https://upstream.test/v1',key:'upstream-key',models:['gpt-test'],latencyMs:Infinity}],
    onModelResult: async (model, ms, ok, route) => { observed = {model,ms,ok,route}; },
    fetchImpl: async () => new Response(JSON.stringify({id:'r1',choices:[{message:{role:'assistant',content:'ok'},finish_reason:'stop'}],usage:{prompt_tokens:2,completion_tokens:3,total_tokens:5}}), {status:200,headers:{'content-type':'application/json'}})
  });
  try {
    const started=await relay.start('local-key');
    const response=await fetch(started.baseUrl+'/chat/completions',{method:'POST',headers:{authorization:'Bearer local-key','content-type':'application/json'},body:JSON.stringify({model:'gpt-test',messages:[{role:'user',content:'x'}]})});
    assert.equal(response.status,200);
    await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal(relay.status().usage.totalTokens,5);
    assert.equal(observed.model,'gpt-test');
    assert.equal(observed.ok,true);
    assert.equal(observed.route.siteId,'site');
    assert.equal(observed.route.accountId,'account');
  } finally { await relay.stop(); }
});
