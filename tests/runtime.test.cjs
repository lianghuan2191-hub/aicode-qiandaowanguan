'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fixtures = require('./fixtures/api-responses.json');
const api = require('../src/runtime/main.js');

const siteBase = { id:'demo', name:'Demo', baseUrl:'https://demo.example', family:'auto', enabled:true };
const account = { id:'main', name:'Main', authType:'bearer', enabled:true, credentialSaved:true, vaultRef:'0123456789abcdef0123456789abcdef' };
const response = (fixture) => ({status:fixture.status,body:JSON.stringify(fixture.body),headers:{},truncated:false});

function fixtureHost({http, state, secrets = {}, readError = null} = {}) {
  let stateText = JSON.stringify(state || (() => { const s=api.emptyState(); s.sites=[api.normalizeSite({...siteBase,accounts:[account]})]; return s; })());
  const vault = new Map(Object.entries(secrets));
  const calls = [];
  const host = async (method, params) => {
    calls.push({method,params});
    if (method === 'host.fs.read') { if(readError) throw readError; return {content:stateText,size:Buffer.byteLength(stateText)}; }
    if (method === 'host.fs.mkdir') return {ok:true};
    if (method === 'host.fs.write') { stateText=params.content; return {ok:true}; }
    if (method === 'host.fs.stat') return {exists:true};
    if (method === 'host.secrets.get') return {value:vault.get(params.key) || ''};
    if (method === 'host.secrets.set') { vault.set(params.key,params.value); return {ok:true}; }
    if (method === 'host.secrets.delete') { vault.delete(params.key); return {ok:true}; }
    if (method === 'host.http.request') return http(params,calls);
    throw new Error('Unexpected host method '+method);
  };
  return {host,calls,vault,get state(){return JSON.parse(stateText)}};
}
function install(fixture){api.setHostCallForTests(fixture.host);}
function uninstall(){api.setHostCallForTests(null);}

test('request log export writes only allowlisted metadata as formula-safe CSV',async()=>{
  const wrapped=fixtureHost();
  install(wrapped);
  try{
    const result=await api.exportRequests({logs:[{at:'2026-12-15T00:00:00.000Z',requestId:'810fa861-136b-4bb5-bb16-c00087d1fa52',ok:true,status:200,ms:12,model:'=IMPORTXML(1)',method:'POST',path:'/v1/chat/completions',siteName:'Demo, "West"',accountName:'Main',inputTokens:2,outputTokens:3,tokens:5,authorization:'Bearer secret'}]});
    const write=wrapped.calls.find(call=>call.method==='host.fs.write'&&call.params.path===result.path);
    assert.ok(write);
    assert.equal(result.count,1);
    assert.equal(write.params.content.charCodeAt(0),0xFEFF);
    assert.match(write.params.content,/"时间","Request ID"/);
    assert.match(write.params.content,/"'=IMPORTXML\(1\)"/);
    assert.match(write.params.content,/"Demo, ""West"""/);
    assert.doesNotMatch(write.params.content,/Bearer secret|authorization/i);
    assert.ok(write.params.content.includes(String.fromCharCode(13,10)));
  }finally{uninstall();}
});

test('legacy account model keys become routed provider metadata without copying secrets',()=>{
  const state=api.emptyState();
  const normalized=api.normalizeSite({id:'demo',name:'Demo',baseUrl:'https://demo.example',family:'auto',accounts:[{id:'main',name:'Main',enabled:true,routed:true,modelKeySaved:true,vaultRef:'0123456789abcdef0123456789abcdef',models:['gpt-test']}]});
  assert.equal(normalized.modelKeys.length,1);
  assert.equal(normalized.modelKeys[0].legacy,true);
  assert.equal(normalized.modelKeys[0].routed,true);
  assert.equal(normalized.modelKeys[0].secretRef,'0123456789abcdef0123456789abcdef.models');
  assert.equal(JSON.stringify(normalized).includes('Bearer'),false);
  assert.equal(state.sites.length,0);
});

test('duplicate and negative check-in messages use separate fixtures',()=>{
  assert.equal(api.interpretCheckin({status:200,ok:true,json:fixtures.duplicateCheckin.body}).status,'already');
  assert.equal(api.interpretCheckin({status:fixtures.duplicateCheckinCode.status,ok:false,json:fixtures.duplicateCheckinCode.body}).status,'already');
  assert.equal(api.interpretCheckin({status:200,ok:true,json:fixtures.negativeCheckin.body}).status,'error');
  assert.equal(api.interpretCheckin({status:200,ok:true,json:{success:false,message:'check-in already completed'}}).status,'already');
});

test('401 refresh-token JSON is refreshed and persisted on account save',async()=>{
  const s=api.emptyState();s.sites=[api.normalizeSite({...siteBase,family:'sub2api',accounts:[{...account,credentialSaved:false}]})];
  const wrapped=fixtureHost({state:s,secrets:{['checkin-gateway.account.'+account.vaultRef]:JSON.stringify({accessToken:'old',refreshToken:'refresh-old'})},http:async params=>{
    const url=new URL(params.url);
    if(url.pathname==='/api/v1/auth/me'&&params.headers.Authorization==='Bearer old')return response(fixtures.expiredPanelToken);
    if(url.pathname==='/api/v1/auth/refresh')return response(fixtures.refreshedPanelToken);
    if(url.pathname==='/api/v1/auth/me')return response(fixtures.profile);
    if(url.pathname==='/api/v1/user/checkin')return response(fixtures.checkinStatus);
    throw new Error('unexpected '+params.url);
  }});
  install(wrapped);
  try{
    const out=await api.uiHandlers['ui.saveAccount']({siteId:'demo',account:{...account,name:'Main'},credential:JSON.stringify({access_token:'old',refresh_token:'refresh-old'})});
    assert.equal(out.account.credentialSaved,true);
    const stored=[...wrapped.vault.values()].map(value=>{try{return JSON.parse(value)}catch{return null}}).find(value=>value?.accessToken==='new');
    assert.ok(stored);assert.equal(stored.refreshToken,'refresh-new');
  }finally{uninstall();}
});

test('404 status fixture falls through to next read-only endpoint',async()=>{
  const s=api.emptyState();s.sites=[api.normalizeSite({...siteBase,accounts:[account]})];
  const wrapped=fixtureHost({state:s,secrets:{['checkin-gateway.account.'+account.vaultRef]:'token'},http:async params=>{
    const p=new URL(params.url).pathname;
    if(p==='/api/user/self')return response(fixtures.profile);
    if(p==='/api/user/checkin')return response(fixtures.missingEndpoint);
    if(p==='/api/user/check_in_status')return response(fixtures.checkinStatus);
    if(p==='/api/status')return response(200,{data:{quota_per_unit:1}});
    throw new Error('unexpected '+params.url);
  }});
  install(wrapped);try{const out=await api.uiHandlers['ui.probe']({siteId:'demo'});assert.equal(out.checkin.checked,false);}finally{uninstall();}
});

test('429 fixture retries the configured number of times',async()=>{
  const s=api.emptyState();s.sites=[api.normalizeSite({...siteBase,accounts:[account]})];let posts=0;
  const wrapped=fixtureHost({state:s,secrets:{['checkin-gateway.account.'+account.vaultRef]:'token'},http:async params=>{
    const p=new URL(params.url).pathname;
    if(p==='/api/user/self')return response(fixtures.profile);
    if(p==='/api/user/checkin'){
      if(params.method==='GET')return response(fixtures.checkinStatus);
      posts++;return posts<3?response(fixtures.rateLimited):response(fixtures.checkinSuccess);
    }
    if(p==='/api/status')return response(200,{data:{quota_per_unit:1}});
    throw new Error('unexpected '+params.url);
  }});
  install(wrapped);try{const out=await api.toolHandlers['tools.checkin']({siteId:'demo',retry:2});assert.equal(posts,3);assert.equal(out.results[0].status,'success');}finally{uninstall();}
});

test('damaged state produces diagnostics and recovery import replaces it',async()=>{
  const backupState=api.emptyState();
  const backup=JSON.stringify({format:'checkin-gateway-backup',version:1,exportedAt:new Date().toISOString(),state:backupState});
  const wrapped=fixtureHost({readError:Object.assign(new Error('invalid JSON state'),{code:'STATE_CORRUPT'})});
  install(wrapped);
  try{
    const diag=await api.uiHandlers['ui.diagnostics']();
    assert.equal(diag.stateReadable,false);
    const recovered=await api.uiHandlers['ui.recover']({text:backup,passphrase:''});
    assert.equal(recovered.sites.length,0);
    assert.equal(wrapped.state.sites.length,0);
  }finally{uninstall();}
});

test('automatic check-in failure stores failed outcome',async()=>{
  const s=api.emptyState();s.settings.autoCheckin=true;s.settings.dailyTime='00:00';s.sites=[api.normalizeSite({...siteBase,accounts:[account]})];
  const wrapped=fixtureHost({state:s,secrets:{['checkin-gateway.account.'+account.vaultRef]:'token'},http:async params=>{
    const p=new URL(params.url).pathname;
    if(p==='/api/user/self')return response(200,{data:{quota:1}});
    if(p==='/api/status')return response(200,{data:{quota_per_unit:1}});
    if(p==='/api/user/checkin'&&params.method==='GET')return response(fixtures.checkinStatus);
    if(p==='/api/user/checkin'&&params.method==='POST')return response(fixtures.checkinFailure);
    throw new Error('unexpected '+params.url);
  }});
  install(wrapped);try{await api.scheduleTick();assert.equal(wrapped.state.settings.lastRunStatus,'failed');}finally{uninstall();}
});
