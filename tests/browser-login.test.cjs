'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const api = require('../src/runtime/main');
const {loginScript} = require('../src/runtime/browser-login');

const origin = 'https://demo.example';
const sessionId = 'plugin:lianghuan2191-hub.checkin-gateway:capture-test';
const storedToken = 'test-panel-access';
const refreshToken = 'test-panel-refresh';
const cookie = 'session=test-cookie-session';
const originalVault = '0123456789abcdef0123456789abcdef';
const keyPrefix = 'checkin-gateway.account.';
const payload = (data,status=200) => ({status,body:JSON.stringify({success:status===200,data}),headers:{}});
const success = detail => ({status:'success',data:{ok:true,detail}});
const candidate = (extra={}) => ({authType:'bearer',accessToken:storedToken,refreshToken,userId:'42',source:'localStorage',...extra});

function fixture(options={}) {
  const state = api.emptyState();
  state.sites = [api.normalizeSite({id:'demo',name:'Demo',baseUrl:origin,family:options.family || 'sub2api',accounts:options.existing ? [{
    id:'main',name:'Existing',userId:'42',authType:'bearer',enabled:true,routed:true,modelKeySaved:true,credentialSaved:true,
    vaultRef:originalVault,models:['test-model'],lastBalance:7
  }] : []})];
  let stateText = JSON.stringify(state);
  const calls = [];
  const vault = new Map(options.existing ? [[keyPrefix+originalVault,JSON.stringify({accessToken:'previous-access',refreshToken:'previous-refresh'})],[keyPrefix+originalVault+'.models','sk-test-model-key']] : []);
  const mock = {calls,vault,unauthorized:false,changedUser:false,failWrite:false,failSecret:false,
    get state(){return JSON.parse(stateText)},mutate(fn){const value=JSON.parse(stateText);fn(value);stateText=JSON.stringify(value)}};
  mock.host = async (method,params={}) => {
    calls.push({method,params});
    if(method==='host.fs.read')return {content:stateText,size:Buffer.byteLength(stateText)};
    if(method==='host.fs.write'){if(mock.failWrite)throw new Error('test disk full');stateText=params.content;return {ok:true};}
    if(method==='host.fs.stat')return {exists:true};
    if(method==='host.secrets.get')return {value:vault.get(params.key)||''};
    if(method==='host.secrets.set'){if(mock.failSecret)throw new Error('test vault failed');vault.set(params.key,params.value);return {ok:true};}
    if(method==='host.secrets.delete'){vault.delete(params.key);return {ok:true};}
    if(method==='host.tools.list')return {tools:[{name:'browser',type:'builtin',inputSchema:{properties:{action:{enum:['listTabs','evaluate']}}}}]};
    if(method==='host.tools.execute'){
      if(options.denied)return {status:'error',code:'TOOL_USER_REJECTED'};
      if(params.arguments.action==='listTabs')return success({activeTabId:'tab-1',tabs:options.tabs || [{id:'tab-1',url:origin+'/dashboard'}]});
      assert.equal(params.arguments.action,'evaluate');
      if(options.evaluated)return options.evaluated;
      return success({value:JSON.stringify({origin:options.capturedOrigin || origin,candidates:options.candidates || [candidate()]})});
    }
    if(method==='host.http.request'){
      assert.equal(new URL(params.url).origin,origin);
      assert.equal(params.method,'GET','login import must never claim or refresh tokens');
      if(mock.unauthorized)return payload({},401);
      const p=new URL(params.url).pathname;
      if(['/api/v1/auth/me','/api/user/self'].includes(p)) {
        const id=options.identityFor ? options.identityFor(params.headers) : mock.changedUser ? '99' : options.profileId === undefined ? '42' : options.profileId;
        return payload({...(id===null?{}:{id}),username:'Demo user',balance:12.5,...options.profile});
      }
      if(p==='/api/status')return payload({quota_per_unit:500000});
      return payload({checked_in_today:false});
    }
    throw new Error('unexpected host method '+method);
  };
  return mock;
}

function capture(mock,accountId='') {
  api.setHostCallForTests(mock.host);
  return api.uiHandlers['ui.captureLogin']({siteId:'demo',accountId,sessionId,confirmed:true});
}
async function cancel(value) { if(value?.captureId) await api.uiHandlers['ui.cancelLogin']({captureId:value.captureId}); }

test.afterEach(()=>api.setHostCallForTests(null));

test('script checks origin before touching storage or cookies',()=>{
  let reads=0;
  const result=vm.runInNewContext(loginScript(origin),{location:{origin:'https://other.example'},get window(){reads++;throw new Error('unexpected');},get document(){reads++;throw new Error('unexpected');}});
  assert.equal(reads,0);assert.deepEqual(JSON.parse(result).candidates,[]);
});

test('script reads only known auth fields, supports nested state and rejects model keys',()=>{
  const accessed=[];
  const data={access_token:'"'+storedToken+'"',refresh_token:refreshToken,user:JSON.stringify({id:42,password:'must-not-return'}),
    'auth-storage':JSON.stringify({state:{accessToken:'nested-access',refreshToken:'nested-refresh'}}),token:'sk-not-a-panel-key',unrelated:'private-settings'};
  const storage={getItem(key){accessed.push(key);return data[key]||null;}};
  const value=JSON.parse(vm.runInNewContext(loginScript(origin),{location:{origin},window:{localStorage:storage,sessionStorage:{getItem:()=>null}},document:{cookie}}));
  assert.ok(value.candidates.some(item=>item.accessToken===storedToken&&item.refreshToken===refreshToken));
  assert.ok(value.candidates.some(item=>item.accessToken==='nested-access'));
  const authTokenValue=JSON.parse(vm.runInNewContext(loginScript(origin),{location:{origin},document:{cookie:''},window:{
    sessionStorage:{getItem:key=>key==='auth_token'?'web-auth-token':null},localStorage:{getItem:()=>null}
  }}));
  assert.ok(authTokenValue.candidates.some(item=>item.accessToken==='web-auth-token'));
  assert.equal(value.candidates.find(item=>item.authType==='cookie').userId,'42');
  assert.ok(!JSON.stringify(value).includes('must-not-return'));
  assert.ok(!JSON.stringify(value).includes('sk-not-a-panel-key'));
  assert.ok(!accessed.includes('unrelated'));
});

test('same access token retains refresh metadata from a richer nested or storage entry',()=>{
  const storage=values=>({getItem:key=>values[key]||null});
  for(const session of [{access_token:storedToken},{}]) {
    const value=JSON.parse(vm.runInNewContext(loginScript(origin),{location:{origin},document:{cookie:''},window:{
      sessionStorage:storage(session),localStorage:storage({access_token:storedToken,
        'auth-storage':JSON.stringify({state:{accessToken:storedToken,refreshToken}}),
        authStore:JSON.stringify({accessToken:storedToken,refreshToken:'conflicting-refresh'})})
    }}));
    assert.equal(value.candidates.length,1);
    assert.equal(value.candidates[0].refreshToken,refreshToken);
  }
});

test('script tolerates unavailable web storage and cookies',()=>{
  const value=JSON.parse(vm.runInNewContext(loginScript(origin),{location:{origin},window:{get localStorage(){throw new Error('blocked');},get sessionStorage(){throw new Error('blocked');}},document:{get cookie(){throw new Error('blocked');}}}));
  assert.equal(value.candidates.length,0);
});

test('explicit consent and plugin-scoped session are mandatory',async()=>{
  const mock=fixture();api.setHostCallForTests(mock.host);
  await assert.rejects(api.uiHandlers['ui.captureLogin']({siteId:'demo',sessionId}),/确认/);
  assert.equal(mock.calls.length,0);
  await assert.rejects(api.uiHandlers['ui.captureLogin']({siteId:'demo',sessionId:'chat-session',confirmed:true}),/会话无效/);
  assert.ok(!mock.calls.some(call=>call.method==='host.tools.execute'));
});

for(const url of ['https://other.example/dashboard','https://demo.example.evil.test/','http://demo.example/','https://demo.example:444/','https://name:password@demo.example/']) {
  test('refuses non-matching tab '+url,async()=>{
    const mock=fixture({tabs:[{id:'tab-1',url}]});
    await assert.rejects(capture(mock),/不会读取其他站点/);
    assert.ok(!mock.calls.some(call=>call.params.arguments?.action==='evaluate'));
    assert.equal(mock.vault.size,0);
  });
}

test('ambiguous inactive tabs are not guessed',async()=>{
  const mock=fixture({tabs:[{id:'a',url:origin},{id:'b',url:origin}]});
  await assert.rejects(capture(mock),/多个标签/);
});

test('navigation race fails closed before making authenticated HTTP requests',async()=>{
  const mock=fixture({capturedOrigin:'https://other.example'});
  await assert.rejects(capture(mock),/页面已切换/);
  assert.ok(!mock.calls.some(call=>call.method==='host.http.request'));
});

test('denied browser approval leaves original secrets untouched',async()=>{
  const mock=fixture({existing:true,denied:true});const before=[...mock.vault];
  await assert.rejects(capture(mock,'main'),/未获授权/);
  assert.deepEqual([...mock.vault],before);
});

test('HttpOnly-only or unsupported login state returns actionable message',async()=>{
  const mock=fixture({candidates:[]});
  await assert.rejects(capture(mock),/HttpOnly/);
  assert.equal(mock.vault.size,0);
});

test('malformed, truncated and hostile evaluation output is not saved',async()=>{
  for(const evaluated of [
    {status:'success',dataTruncated:true,data:{ok:true,detail:{value:'secret'}}},
    success({value:'not json'}),
    success({value:{origin,candidates:[candidate({accessToken:'bad\nheader'}),candidate({accessToken:'sk-model-key'})]}})
  ]) {
    const mock=fixture({evaluated});
    await assert.rejects(capture(mock));assert.equal(mock.vault.size,0);
  }
});

test('capture previews identity, writes nothing, then saves encrypted access and refresh tokens',async()=>{
  const mock=fixture();const out=await capture(mock);
  assert.equal(out.preview.userId,'42');assert.equal(out.preview.balance,12.5);
  assert.ok(!JSON.stringify(out).includes(storedToken));assert.ok(!JSON.stringify(out).includes(refreshToken));
  assert.equal(mock.vault.size,0);assert.equal(mock.state.sites[0].accounts.length,0);
  assert.ok(!mock.calls.some(call=>call.method==='host.fs.write'));
  await assert.rejects(api.uiHandlers['ui.saveLogin']({captureId:out.captureId}),/确认/);
  const saved=await api.uiHandlers['ui.saveLogin']({captureId:out.captureId,confirmed:true,name:'My account'});
  assert.equal(saved.account.name,'My account');assert.equal(saved.account.credentialSaved,true);assert.equal(saved.account.useLoginTokenForModels,true);assert.equal(saved.account.routed,true);
  assert.ok(mock.calls.some(call=>call.method==='host.http.request'&&call.params.headers.Authorization===`Bearer ${storedToken}`));
  const secret=[...mock.vault.values()][0];assert.deepEqual(JSON.parse(secret),{accessToken:storedToken,refreshToken});
  assert.ok(!JSON.stringify(saved).includes(storedToken));assert.ok(!JSON.stringify(mock.state).includes(refreshToken));
  const backup=await api.uiHandlers['ui.export']({includeCredentials:false});
  assert.ok(!backup.includes(storedToken));assert.ok(!backup.includes(refreshToken));
  await assert.rejects(api.uiHandlers['ui.saveLogin']({captureId:out.captureId,confirmed:true}),/过期或取消/);
});

test('newapi cookie import preserves model key, routing, cached models, and drops prior refresh token',async()=>{
  const mock=fixture({existing:true,family:'newapi',candidates:[{authType:'cookie',cookie,source:'Cookie',userId:'42'}]});
  const out=await capture(mock,'main');
  assert.equal(out.preview.authType,'cookie');
  const saved=await api.uiHandlers['ui.saveLogin']({captureId:out.captureId,confirmed:true});
  assert.equal(saved.account.routed,true);assert.deepEqual(saved.account.models,['test-model']);
  assert.equal(mock.vault.get(keyPrefix+mock.state.sites[0].accounts[0].vaultRef),cookie);
  assert.ok([...mock.vault.values()].includes(cookie));assert.ok([...mock.vault.values()].includes('sk-test-model-key'));
  assert.ok(![...mock.vault.values()].some(value=>value.includes('previous-refresh')));
  assert.ok(mock.calls.some(call=>call.method==='host.http.request'&&call.params.headers.Cookie===cookie&&call.params.headers['New-Api-User']==='42'));
});

test('sub2api cookie import never inherits an old bearer refresh token',async()=>{
  const mock=fixture({existing:true,candidates:[{authType:'cookie',cookie,source:'Cookie'}]});
  const out=await capture(mock,'main');
  await api.uiHandlers['ui.saveLogin']({captureId:out.captureId,confirmed:true});
  assert.ok([...mock.vault.values()].includes(cookie));
  assert.ok(![...mock.vault.values()].some(value=>value.includes('previous-refresh')));
});

test('wrong account never overwrites existing authorization',async()=>{
  const mock=fixture({existing:true,profileId:'99'});const before=[...mock.vault];
  await assert.rejects(capture(mock,'main'),/不匹配/);
  assert.deepEqual([...mock.vault],before);assert.equal(mock.state.sites[0].accounts[0].lastBalance,7);
});

test('conflicting browser identities require an explicit account selection',async()=>{
  const mock=fixture({family:'newapi',candidates:[candidate({userId:''}),candidate({accessToken:'second-access',userId:''})],
    identityFor:headers=>headers.Authorization==='Bearer second-access'?'99':'42'});
  await assert.rejects(capture(mock),/多个账号/);
  assert.equal(mock.vault.size,0);
});

test('newapi quota is converted consistently in preview and saved balance',async()=>{
  const mock=fixture({family:'newapi',profile:{quota:1000000}});
  const out=await capture(mock);assert.equal(out.preview.balance,2);
  const result=await api.uiHandlers['ui.saveLogin']({captureId:out.captureId,confirmed:true});
  assert.equal(result.account.lastBalance,2);
});

test('same-site active tab is selected among multiple tabs',async()=>{
  const mock=fixture({tabs:[{id:'tab-2',url:origin+'/other'},{id:'tab-1',url:origin+'/dashboard'}]});
  const out=await capture(mock);
  const evaluated=mock.calls.find(call=>call.params.arguments?.action==='evaluate');
  assert.equal(evaluated.params.arguments.tabId,'tab-1');await cancel(out);
});

test('missing account identity is not inferred from web storage',async()=>{
  const mock=fixture({family:'newapi',profileId:null});
  await assert.rejects(capture(mock),/未能验证/);assert.equal(mock.vault.size,0);
});

test('expiry, invalid authorization and account switch during preview preserve old vault',async()=>{
  for(const mode of ['unauthorized','changedUser','expired']) {
    const mock=fixture({existing:true});const out=await capture(mock,'main');const before=[...mock.vault];
    const now=Date.now;
    if(mode==='expired')Date.now=()=>out.preview.expiresAt+1;else mock[mode]=true;
    try{await assert.rejects(api.uiHandlers['ui.saveLogin']({captureId:out.captureId,confirmed:true}));}
    finally{Date.now=now;}
    assert.deepEqual([...mock.vault],before);
  }
});

test('cancelled preview cannot be saved',async()=>{
  const mock=fixture();const out=await capture(mock);await cancel(out);
  await assert.rejects(api.uiHandlers['ui.saveLogin']({captureId:out.captureId,confirmed:true}),/取消/);
  assert.equal(mock.vault.size,0);
});

test('retry replaces previous preview without persisting it',async()=>{
  const mock=fixture();const first=await capture(mock),second=await capture(mock);
  await assert.rejects(api.uiHandlers['ui.saveLogin']({captureId:first.captureId,confirmed:true}),/取消/);
  assert.equal(mock.vault.size,0);await cancel(second);
});

test('site or account edit invalidates preview',async()=>{
  const mock=fixture({existing:true});const out=await capture(mock,'main');const before=[...mock.vault];
  mock.mutate(state=>state.sites[0].accounts[0].name='Changed');
  await assert.rejects(api.uiHandlers['ui.saveLogin']({captureId:out.captureId,confirmed:true}),/已修改/);
  assert.deepEqual([...mock.vault],before);
});

test('vault or configuration write failure preserves original credential and model key',async()=>{
  for(const flag of ['failWrite','failSecret']) {
    const mock=fixture({existing:true});const out=await capture(mock,'main');const before=[...mock.vault];
    mock[flag]=true;
    await assert.rejects(api.uiHandlers['ui.saveLogin']({captureId:out.captureId,confirmed:true}));
    assert.deepEqual([...mock.vault],before);assert.equal(mock.state.sites[0].accounts[0].vaultRef,originalVault);
  }
});

test('concurrent save consumes preview exactly once',async()=>{
  const mock=fixture();const out=await capture(mock);
  const first=api.uiHandlers['ui.saveLogin']({captureId:out.captureId,confirmed:true,name:'One'});
  await assert.rejects(api.uiHandlers['ui.saveLogin']({captureId:out.captureId,confirmed:true,name:'Two'}),/正在保存/);
  await assert.rejects(Promise.resolve().then(()=>api.uiHandlers['ui.cancelLogin']({captureId:out.captureId})),/正在保存/);
  await first;assert.equal(mock.state.sites[0].accounts.length,1);
});

test('browser and HTTP steps share a total budget below the page invoke limit',async()=>{
  for(const slowAction of ['listTabs','evaluate']) {
    const mock=fixture(),host=mock.host,now=Date.now,started=now();let elapsed=0;
    Date.now=()=>started+elapsed;
    mock.host=async(method,params)=>{
      const result=await host(method,params);
      if(method==='host.tools.execute'&&params.arguments.action===slowAction)elapsed=51_000;
      return result;
    };
    try{await assert.rejects(capture(mock),/超时/);}finally{Date.now=now;}
    assert.ok(!mock.calls.some(call=>call.method==='host.http.request'));
    assert.equal(mock.vault.size,0);
  }
});

test('profile echo of refresh tokens or individual cookie values is never returned',async()=>{
  for(const options of [
    {profile:{username:refreshToken}},
    {candidates:[candidate({refreshToken:'long-refresh-'.repeat(30)})],profile:{username:'long-refresh-'.repeat(30)}},
    {candidates:[{authType:'cookie',cookie,source:'Cookie'}],profile:{username:'test-cookie-session'}}
  ]) {
    const mock=fixture(options);
    await assert.rejects(capture(mock),error=>{
      assert.match(error.message,/敏感字段/);
      assert.ok(!error.message.includes(refreshToken));assert.ok(!error.message.includes('test-cookie-session'));return true;
    });
    assert.equal(mock.vault.size,0);
  }
});

test('save recheck also rejects echoed secrets without overwriting authorization',async()=>{
  const profile={username:'Account'},mock=fixture({existing:true,profile});
  const out=await capture(mock,'main'),before=[...mock.vault];
  profile.username=refreshToken;
  await assert.rejects(api.uiHandlers['ui.saveLogin']({captureId:out.captureId,confirmed:true}),/敏感字段/);
  assert.deepEqual([...mock.vault],before);
});

test('importing a verified ID into an unbound account preserves model routing and cache',async()=>{
  const mock=fixture({existing:true,family:'newapi'});
  mock.mutate(state=>state.sites[0].accounts[0].userId='');
  const out=await capture(mock,'main');
  const saved=await api.uiHandlers['ui.saveLogin']({captureId:out.captureId,confirmed:true});
  assert.equal(saved.account.userId,'42');assert.equal(saved.account.routed,true);
  assert.deepEqual(saved.account.models,['test-model']);
});

test('browser runtime receives only site origin and fixed script, not existing vault contents',async()=>{
  const mock=fixture({existing:true});const out=await capture(mock,'main');
  const browserCalls=mock.calls.filter(call=>call.method==='host.tools.execute');
  assert.ok(browserCalls.every(call=>call.params.sessionId===sessionId));
  assert.ok(!JSON.stringify(browserCalls).includes('previous-access'));
  assert.ok(!JSON.stringify(browserCalls).includes('sk-test-model-key'));
  await cancel(out);
});
