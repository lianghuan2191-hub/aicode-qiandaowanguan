'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fixtures = require('./fixtures/api-responses.json');
const api = require('../src/runtime/main.js');

const siteBase = { id:'demo', name:'Demo', baseUrl:'https://demo.example', family:'auto', enabled:true };
const account = { id:'main', name:'Main', authType:'bearer', enabled:true, credentialSaved:true, vaultRef:'0123456789abcdef0123456789abcdef' };
const response = (fixture) => { const body=fixture.body ?? fixture; const parsed=typeof body==='string'?body:JSON.stringify(body); let json; try { json=JSON.parse(parsed); } catch {} return {ok:fixture.status>=200&&fixture.status<300,status:fixture.status,body:parsed,json,headers:{},truncated:false}; };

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

test('model Key save uses a compact encrypted-secret key for long site and key IDs',async()=>{
  const siteId='s'.repeat(80), keyId='k'.repeat(80);
  const state=api.emptyState();
  state.sites=[api.normalizeSite({id:siteId,name:'Demo',baseUrl:'https://demo.example',family:'auto'})];
  const wrapped=fixtureHost({state});
  const host=wrapped.host;
  wrapped.host=async(method,params)=>{
    if(method==='host.secrets.set'&&params.key.length>63)throw new Error('invalid secret key');
    return host(method,params);
  };
  install(wrapped);
  try{
    const saved=await api.uiHandlers['ui.saveModelKey']({siteId,apiKey:'model-api-key-secret',modelKey:{id:keyId,label:'Main',protocol:'auto',clientProfile:'native',priority:0,weight:1,models:[],enabled:true}});
    const metadata=wrapped.state.sites[0].modelKeys[0];
    const secretKey='checkin-gateway.account.'+metadata.secretRef;
    assert.match(metadata.secretRef,/^m[0-9a-f]{32}$/);
    assert.ok(secretKey.length<=63);
    assert.equal(wrapped.vault.get(secretKey),'model-api-key-secret');
    assert.equal(saved.sites[0].modelKeys[0].label,'Main');
    assert.equal(JSON.stringify(saved).includes('model-api-key-secret'),false);
  }finally{uninstall();}
});

test('encrypted backups include standalone model keys and restore them with fresh secret refs',async()=>{
  const state=api.emptyState();
  state.sites=[api.normalizeSite({...siteBase,modelKeys:[{id:'standalone',label:'Standalone',secretRef:'old-model-ref',models:['model-a'],routed:true,enabled:true}]})];
  const wrapped=fixtureHost({state,secrets:{'checkin-gateway.account.old-model-ref':'standalone-secret'}});
  install(wrapped);
  try{
    const backup=await api.uiHandlers['ui.export']({includeCredentials:true,passphrase:'backup-pass'});
    assert.equal(backup.includes('standalone-secret'),false);
    assert.equal(backup.includes('old-model-ref'),false);
    const restored=await api.uiHandlers['ui.import']({text:backup,passphrase:'backup-pass'});
    const key=wrapped.state.sites[0].modelKeys[0];
    assert.equal(key.missingSecret,false);
    assert.equal(key.routed,true);
    assert.match(key.secretRef,/^m[0-9a-f]{32}$/);
    assert.equal(wrapped.vault.get('checkin-gateway.account.'+key.secretRef),'standalone-secret');
    assert.equal(wrapped.vault.has('checkin-gateway.account.old-model-ref'),false);
    assert.equal(restored.sites[0].modelKeys[0].secretRef,undefined);
  }finally{uninstall();}
});

test('unencrypted backup restores standalone model metadata as disabled when its secret is absent',async()=>{
  const state=api.emptyState();
  state.sites=[api.normalizeSite({...siteBase,modelKeys:[{id:'standalone',label:'Standalone',secretRef:'old-model-ref',models:['model-a'],routed:true,enabled:true}]})];
  const wrapped=fixtureHost({state,secrets:{'checkin-gateway.account.old-model-ref':'standalone-secret'}});
  install(wrapped);
  try{
    const backup=await api.uiHandlers['ui.export']({includeCredentials:false});
    const restored=await api.uiHandlers['ui.import']({text:backup,passphrase:''});
    const key=wrapped.state.sites[0].modelKeys[0];
    assert.equal(key.missingSecret,true);
    assert.equal(key.routed,false);
    assert.equal(key.disabledReason,'备份未包含模型密钥');
    assert.equal(restored.keyPool.active,0);
  }finally{uninstall();}
});

test('replacing an invalid standalone model key clears failure state and restores routing',async()=>{
  const state=api.emptyState();
  state.sites=[api.normalizeSite({...siteBase,modelKeys:[{id:'standalone',label:'Standalone',secretRef:'old-model-ref',models:['model-a'],routed:true,enabled:true,invalid:true,missingSecret:true,disabledReason:'upstream 401',cooldownUntil:Date.now()+60_000,failureCount:4,lastFailureAt:Date.now(),lastFailureStatus:401,stats:{failed:4,lastErrorType:'invalid'}}]})];
  const wrapped=fixtureHost({state,secrets:{'checkin-gateway.account.old-model-ref':'old-secret'}});
  install(wrapped);
  try{
    const result=await api.uiHandlers['ui.saveModelKey']({siteId:'demo',apiKey:'new-secret',modelKey:{id:'standalone',label:'Standalone',models:['model-a'],enabled:true,routed:true}});
    const key=wrapped.state.sites[0].modelKeys[0];
    assert.equal(key.invalid,false);
    assert.equal(key.missingSecret,false);
    assert.equal(key.disabledReason,'');
    assert.equal(key.cooldownUntil,0);
    assert.equal(key.failureCount,0);
    assert.equal(key.lastFailureAt,0);
    assert.equal(key.lastFailureStatus,0);
    assert.equal(key.routed,true);
    assert.equal(wrapped.vault.get('checkin-gateway.account.old-model-ref'),'new-secret');
    assert.equal(result.keyPool.active,1);
  }finally{uninstall();}
});

test('site turn guard settings normalize safely and survive save/update',async()=>{
  const site=api.normalizeSite({...siteBase,turnGuard:{enabled:true,mode:'calls',maxTurns:999,keepRecentTurns:999,rotateTurns:3,callFoldKeepTurns:999,tokenBudget:1}});
  assert.deepEqual(site.turnGuard,{enabled:true,mode:'calls',maxTurns:98,keepRecentTurns:93,handoffKeepTurns:12,tokenBudget:10000,foldStep:50000,rotateTurns:15,callFoldEnabled:true,callFoldMaxTurns:80,callFoldKeepTurns:45,callTokenBudget:240000,maxDigestChars:18000,logCompactions:true});
  const wrapped=fixtureHost();
  install(wrapped);
  try{
    const saved=await api.uiHandlers['ui.updateSiteOptions']({siteId:'demo',options:{turnGuard:{enabled:true,mode:'handoff',maxTurns:70,keepRecentTurns:20}}});
    assert.equal(saved.sites[0].turnGuard.enabled,true);
    assert.equal(saved.sites[0].turnGuard.mode,'handoff');
    assert.equal(wrapped.state.sites[0].turnGuard.keepRecentTurns,20);
  }finally{uninstall();}
});

test('model lab can refresh and test a standalone model key by keyId',async()=>{
  const state=api.emptyState();
  state.sites=[api.normalizeSite({...siteBase,modelKeys:[{id:'standalone',label:'Standalone',secretRef:'model-ref',protocol:'openai',models:['model-a'],routed:true,enabled:true}]})];
  const calls=[];
  const wrapped=fixtureHost({state,secrets:{'checkin-gateway.account.model-ref':'model-secret'},http:async params=>{
    calls.push(params);
    const path=new URL(params.url).pathname;
    if(path==='/v1/models')return response({status:200,body:{data:[{id:'model-a'},{id:'model-b'}]}});
    if(path==='/v1/chat/completions')return response({status:200,body:{id:'cmpl-test',choices:[{message:{role:'assistant',content:'OK'},finish_reason:'stop'}]}});
    throw new Error('unexpected '+params.url);
  }});
  install(wrapped);
  try{
    const refreshed=await api.uiHandlers['ui.models']({siteId:'demo',keyId:'standalone'});
    assert.equal(refreshed.results[0].status,'ok');
    assert.deepEqual(refreshed.results[0].models,['model-a','model-b']);
    const tested=await api.uiHandlers['ui.testModel']({siteId:'demo',keyId:'standalone',model:'model-b'});
    assert.equal(tested.status,'ok');
    assert.equal(tested.keyId,'standalone');
    assert.equal(calls.at(-1).headers.Authorization,'Bearer model-secret');
    assert.equal(wrapped.state.sites[0].modelKeys[0].models.includes('model-b'),true);
  }finally{uninstall();}
});

test('provider model routes use supplier/model names and disambiguate duplicate supplier names',()=>{
  const routes=api.namespaceModelRoutes([
    {siteId:'one',siteName:'供应商 A',models:['gpt-shared','claude-x','gpt-shared']},
    {siteId:'two',siteName:'供应商 A',models:['gpt-shared']},
    {siteId:'three',siteName:'供应商 B',models:['gpt-shared']},
    {siteId:'four',siteName:'供应商 C',models:['x'.repeat(200)]}
  ]);
  assert.deepEqual(routes.slice(0,3).map(route=>route.models),[
    ['供应商 A (one)/gpt-shared','供应商 A (one)/claude-x'],
    ['供应商 A (two)/gpt-shared'],
    ['供应商 B/gpt-shared']
  ]);
  assert.deepEqual(Object.fromEntries(Object.entries(routes[0].modelMap)),{
    '供应商 A (one)/gpt-shared':'gpt-shared',
    '供应商 A (one)/claude-x':'claude-x'
  });
  assert.deepEqual(routes[3].models,[]);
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

test('browser bearer credential can be enabled as the account model key and is sent in Authorization',async()=>{
  const s=api.emptyState();
  s.sites=[api.normalizeSite({...siteBase,family:'newapi',accounts:[{...account,name:'Web login',credentialSaved:false}]})];
  const token='browser-auth-token';
  let stateText=JSON.stringify(s);
  const vault=new Map();
  const calls=[];
  const host=async(method,params)=>{
    calls.push({method,params});
    if(method==='host.fs.read')return {content:stateText,size:Buffer.byteLength(stateText)};
    if(method==='host.fs.write'){stateText=params.content;return {ok:true};}
    if(method==='host.fs.stat')return {exists:true};
    if(method==='host.secrets.get')return {value:vault.get(params.key)||''};
    if(method==='host.secrets.set'){vault.set(params.key,params.value);return {ok:true};}
    if(method==='host.secrets.delete'){vault.delete(params.key);return {ok:true};}
    if(method==='host.http.request'){
      if(params.url.endsWith('/api/user/self'))return response({status:200,body:{success:true,data:{id:'7',username:'Web login',balance:10}}});
      if(params.url.endsWith('/v1/models'))return {status:200,body:JSON.stringify({data:[{id:'model-a'}]}),headers:{},truncated:false};
      return {status:404,body:'{}',headers:{},truncated:false};
    }
    throw new Error('unexpected '+method);
  };
  install({host});
  try{
    const saved=await api.uiHandlers['ui.saveAccount']({siteId:'demo',account:{id:'main',name:'Web login',authType:'bearer',enabled:true,routed:true,useLoginTokenForModels:true},credential:token});
    assert.equal(saved.account.useLoginTokenForModels,true);
    assert.equal(saved.account.modelKeySaved,false);
    assert.ok(!JSON.stringify(saved).includes(token));
    const route=api.fetchModels({siteId:'demo',accountId:'main'});
    const result=await route;
    assert.equal(result.results[0].status,'ok',JSON.stringify(result.results[0]));
    const request=calls.find(call=>call.method==='host.http.request'&&call.params.url.endsWith('/v1/models'));
    assert.equal(request.params.headers.Authorization,'Bearer '+token);
    assert.equal(vault.get('checkin-gateway.account.'+saved.account.vaultRef),token);
  }finally{uninstall();}
});

test('login credentials are never accepted as model bearer tokens when auth type is cookie',async()=>{
  const s=api.emptyState();
  s.sites=[api.normalizeSite({...siteBase,accounts:[{...account,authType:'cookie',credentialSaved:true,useLoginTokenForModels:true}]})];
  assert.equal(s.sites[0].accounts[0].useLoginTokenForModels,false);
  assert.equal(s.sites[0].modelKeys.length,0);
});

test('Xingchi Sub2API check-in status is parsed from claimed_today or last_checkin_date',async()=>{
  const today=api.today?api.today():new Date().toISOString().slice(0,10);
  const yesterday=new Date(Date.now()-86400000).toISOString().slice(0,10);
  let afterClaim=false;
  const s=api.emptyState();s.sites=[api.normalizeSite({...siteBase,baseUrl:'https://xingchiapi.com',family:'sub2api',accounts:[{...account,userId:'59767'}]})];
  const wrapped=fixtureHost({state:s,secrets:{['checkin-gateway.account.'+account.vaultRef]:'xingchi-token'},http:async params=>{
    const p=new URL(params.url).pathname;
    if(p==='/api/v1/auth/me')return response({status:200,body:{code:0,data:{id:'59767',username:'fixture',balance:1000}}});
    if(p==='/api/v1/user/checkin'){
      if(params.method==='GET')return response({status:200,body:{code:0,message:'success',data:{enabled:true,amount:300,claimed_today:afterClaim,today,last_checkin_date:afterClaim?today:yesterday}}});
      afterClaim=true;
      return response({status:200,body:{code:0,message:'success',data:{amount:300,status:{claimed_today:true,today}}}});
    }
    throw new Error('unexpected '+params.url);
  }});
  install(wrapped);
  try{
    const refresh=await api.uiHandlers['ui.refresh']({siteId:'demo',accountId:'main'});
    assert.equal(refresh.results[0].status,'ok');assert.equal(refresh.results[0].checkin,false);assert.equal(refresh.results[0].message,undefined);
    const checkin=await api.toolHandlers['tools.checkin']({siteId:'demo',accountId:'main'});
    assert.equal(checkin.results[0].status,'success');assert.equal(checkin.results[0].balance,1000);
  }finally{uninstall();}
});

test('Xingchi claims today when last_checkin_date equals current date',async()=>{
  const today=api.today();
  const s=api.emptyState();s.sites=[api.normalizeSite({...siteBase,baseUrl:'https://xingchiapi.com',family:'sub2api',accounts:[{...account,userId:'59767'}]})];
  const wrapped=fixtureHost({state:s,secrets:{['checkin-gateway.account.'+account.vaultRef]:'xingchi-token'},http:async params=>{
    const p=new URL(params.url).pathname;
    if(p==='/api/v1/auth/me')return response({status:200,body:{code:0,data:{id:'59767',username:'fixture',balance:1000}}});
    if(p==='/api/v1/user/checkin')return response({status:200,body:{code:0,message:'success',data:{enabled:true,amount:300,today,last_checkin_date:today}}});
    throw new Error('unexpected '+params.url);
  }});
  install(wrapped);
  try{const refresh=await api.uiHandlers['ui.refresh']({siteId:'demo',accountId:'main'});assert.equal(refresh.results[0].checkin,true);}finally{uninstall();}
});

test('known Sub2API hosts saved under auto family use Sub2API profile and check-in endpoints',()=>{
  const site=api.normalizeSite({id:'demo',name:'Xingchi',baseUrl:'https://xingchiapi.com',family:'auto',profilePath:'/api/user/self'});
  assert.equal(site.family,'sub2api');
  assert.equal(site.profilePath,'/api/v1/auth/me');
  assert.equal(api.normalizeSite({id:'demo',name:'Jarvis',baseUrl:'https://jarvisai.to',family:'auto'}).family,'sub2api');
});

test('saved SPA page routes are ignored for built-in API protocols',()=>{
  const xingchi=api.normalizeSite({...siteBase,baseUrl:'https://xingchiapi.com',family:'sub2api',checkinStatusPath:'/dashboard',checkinPath:'/redeem'});
  assert.equal(xingchi.checkinStatusPath,'');assert.equal(xingchi.checkinPath,'');
  const customApi=api.normalizeSite({...siteBase,family:'sub2api',checkinStatusPath:'/perks/api/status',checkinPath:'/api/v1/user/checkin'});
  assert.equal(customApi.checkinStatusPath,'/perks/api/status');assert.equal(customApi.checkinPath,'/api/v1/user/checkin');
  const custom=api.normalizeSite({...siteBase,family:'custom',checkinStatusPath:'/custom-status',checkinPath:'/custom-claim'});
  assert.equal(custom.checkinStatusPath,'/custom-status');assert.equal(custom.checkinPath,'/custom-claim');
});

test('Casa uses its redeem API status endpoint after clearing a saved page route',async()=>{
  const s=api.emptyState();s.sites=[api.normalizeSite({...siteBase,baseUrl:'https://apikey.casa',family:'sub2api',checkinStatusPath:'/redeem',accounts:[{...account,userId:'3071'}]})];
  const wrapped=fixtureHost({state:s,secrets:{['checkin-gateway.account.'+account.vaultRef]:'token'},http:async params=>{
    const p=new URL(params.url).pathname;
    if(p==='/api/v1/auth/me')return response({status:200,body:{code:0,data:{id:'3071',username:'fixture',balance:100}}});
    if(p==='/api/v1/redeem/checkin')return response({status:200,body:{code:0,data:{checked_in:false,reward:1,date:'20261216'}}});
    throw new Error('unexpected '+params.url);
  }});
  install(wrapped);
  try{
    const refresh=await api.uiHandlers['ui.refresh']({siteId:'demo',accountId:'main'});
    assert.equal(refresh.results[0].status,'ok');assert.equal(refresh.results[0].checkin,false);
    assert.ok(!wrapped.calls.some(call=>call.method==='host.http.request'&&new URL(call.params.url).pathname==='/redeem'));
    assert.ok(wrapped.calls.some(call=>call.method==='host.http.request'&&new URL(call.params.url).pathname==='/api/v1/redeem/checkin'));
  }finally{uninstall();}
});

test('Jarvis uses its perks API for status and check-in when the saved route was /keys',async()=>{
  const site=api.normalizeSite({...siteBase,baseUrl:'https://jarvisai.to',family:'sub2api',checkinStatusPath:'/keys',accounts:[{...account,userId:'1980'}]});
  const s=api.emptyState();s.sites=[site];let afterClaim=false;
  const wrapped=fixtureHost({state:s,secrets:{['checkin-gateway.account.'+account.vaultRef]:'token'},http:async params=>{
    const p=new URL(params.url).pathname;
    if(p==='/api/v1/auth/me')return response({status:200,body:{code:0,data:{id:'1980',username:'fixture',balance:0}}});
    if(p==='/perks/api/status')return response({status:200,body:{user:{id:1980,name:'fixture'},checkin:{done:afterClaim,amount:300,streak:afterClaim?2:1}}});
    if(p==='/perks/api/checkin'){afterClaim=true;return response({status:200,body:{amount:300,streak:2}});}
    throw new Error('unexpected '+params.url);
  }});
  install(wrapped);
  try{
    const refresh=await api.uiHandlers['ui.refresh']({siteId:'demo',accountId:'main'});
    assert.equal(refresh.results[0].status,'ok');assert.equal(refresh.results[0].checkin,false);
    const checkin=await api.toolHandlers['tools.checkin']({siteId:'demo',accountId:'main'});
    assert.equal(checkin.results[0].status,'success');assert.equal(checkin.results[0].reward,300);
    const post=wrapped.calls.find(call=>call.method==='host.http.request'&&new URL(call.params.url).pathname==='/perks/api/checkin');
    assert.ok(post);assert.equal(post.params.body,undefined);
    assert.ok(!wrapped.calls.some(call=>call.method==='host.http.request'&&new URL(call.params.url).pathname==='/keys'));
  }finally{uninstall();}
});

test('non-JSON 200 status candidate falls through to the next compatible endpoint',async()=>{
  const s=api.emptyState();s.sites=[api.normalizeSite({...siteBase,baseUrl:'https://relay.example',family:'sub2api',accounts:[{...account,userId:'7'}]})];
  const html='<!doctype html><html><body>app</body></html>';
  const wrapped=fixtureHost({state:s,secrets:{['checkin-gateway.account.'+account.vaultRef]:'token'},http:async params=>{
    const p=new URL(params.url).pathname;
    if(p==='/api/v1/auth/me')return response({status:200,body:{code:0,data:{id:'7',username:'fixture',balance:1000}}});
    if(p==='/api/v1/redeem/checkin/status')return response({status:200,body:html});
    if(p==='/api/v1/user/checkin')return response({status:200,body:{code:0,data:{claimed_today:false}}});
    if(['/api/v1/user/checkin/status','/api/checkin/status'].includes(p))return response({status:404,body:{message:'not found'}});
    return response({status:404,body:{message:'not found'}});
  }});
  install(wrapped);
  try{const refresh=await api.uiHandlers['ui.refresh']({siteId:'demo',accountId:'main'});assert.equal(refresh.results[0].status,'ok');assert.equal(refresh.results[0].checkin,false);}finally{uninstall();}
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
