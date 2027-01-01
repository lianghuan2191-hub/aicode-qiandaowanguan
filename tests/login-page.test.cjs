'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {randomUUID} = require('node:crypto');
const html = fs.readFileSync(path.join(__dirname,'../src/pages/config.html'),'utf8');
const glassTheme = fs.readFileSync(path.join(__dirname,'../src/pages/assets/glass-theme.css'),'utf8');
const appBundle = fs.readFileSync(path.join(__dirname,'../src/pages/assets/app.js'),'utf8');
const script = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map(match => match[1]).find(text => text.includes('function openInAiCode'));
const clone = value => JSON.parse(JSON.stringify(value));
const flush = async () => { for (let i=0;i<12;i++) await Promise.resolve(); };
const deferred = () => { let resolve,reject; const promise=new Promise((yes,no)=>{resolve=yes;reject=no;}); return {promise,resolve,reject}; };
const account = {id:'main',name:'Main',userId:'7',enabled:true,credentialSaved:true,modelKeySaved:true,routed:true,lastBalance:8};
const site = {id:'demo',name:'Demo',baseUrl:'https://demo.example',family:'sub2api',enabled:true,accounts:[account,{...account,id:'second',name:'Second'}]};
const state = () => ({today:'2026-12-15',sites:[clone(site)],totals:{},gateway:{},settings:{}});
const capture = (id='capture-1',accountId='main',extra={}) => ({captureId:id,preview:{siteId:'demo',accountId,siteName:'Demo',name:'Logged in',userId:'7',authType:'bearer',balance:12.5,source:'localStorage',expiresAt:Date.now()+300000,...extra}});

function pageFixture(handlers={}) {
  const nodes = new Map(), listeners = new Map(), timers = new Map(), calls = [], resolutions = [], pendingCalls = [], toolCalls = [];
  let timerId=0;
  const confirmations={answer:true,calls:[]};
  class Element {
    constructor(id='',tag='div',attributes='') {
      this.id=id; this.tag=tag; this.attributes=attributes; this.children=[]; this.dataset={}; this.value=''; this.textContent=''; this.disabled=false; this.hidden=false; this.isConnected=true;
      this.classes=new Set();this.selectionStart=0;this.selectionEnd=0;
      this.classList={add:name=>this.classes.add(name),remove:name=>this.classes.delete(name),toggle:(name,on)=>on?this.classes.add(name):this.classes.delete(name)};
      for (const [,key,value] of attributes.matchAll(/data-([a-z-]+)="([^"]*)"/g)) this.dataset[key.replace(/-([a-z])/g,(_,c)=>c.toUpperCase())]=value;
      this.value=attributes.match(/\bvalue="([^"]*)"/)?.[1] || '';
      this.disabled=/\sdisabled(?:\s|$)/.test(attributes);
    }
    set innerHTML(value) {
      for (const child of this.children) { child.innerHTML=''; child.isConnected=false; if(child.id && nodes.get(child.id)===child)nodes.delete(child.id); }
      this.children=[]; this.markup=value;
      for (const [,tag,attributes] of value.matchAll(/<([a-z][\w-]*)\b([^>]*)>/g)) {
        const id=attributes.match(/\bid="([^"]*)"/)?.[1] || '';
        if (!id && tag!=='button' && tag!=='input' && !attributes.includes('role="dialog"')) continue;
        const child=new Element(id,tag,attributes);child.parent=this;
        if (tag==='select') {
          const body=value.split('id="'+id+'"')[1]?.split('</select>')[0] || '';
          child.value=body.match(/<option value="([^"]*)"[^>]*\bselected/)?.[1] ?? body.match(/<option value="([^"]*)"/)?.[1] ?? '';
        }
        this.children.push(child);if(id)nodes.set(id,child);
      }
      const dialog=this.children.find(child=>child.attributes.includes('role="dialog"'));
      if(dialog){dialog.children=this.children.filter(child=>child!==dialog&&child.tag!=='div');for(const child of dialog.children)child.parent=dialog;}
    }
    get innerHTML(){return this.markup || '';}
    matches(selector){if(selector.includes(','))return selector.split(',').some(item=>this.matches(item.trim()));return selector[0]==='#'?this.id===selector.slice(1):selector==='[data-action]'?Boolean(this.dataset.action):selector==='[data-tab]'?Boolean(this.dataset.tab):selector==='button[type="submit"]'?this.tag==='button'&&this.attributes.includes('type="submit"'):selector==='[data-action="dialog-close"]'?this.dataset.action==='dialog-close':selector==='[role="dialog"]'?this.attributes.includes('role="dialog"'):['button','input','textarea','select','a[href]'].includes(selector)?this.tag===selector.replace('[href]',''):selector==='[tabindex]:not([tabindex="-1"])'?this.attributes.includes('tabindex="0"'):false;}
    getAttribute(name){const prefix=name+'="',index=this.attributes.indexOf(prefix);return index<0?null:this.attributes.slice(index+prefix.length).split('"')[0];}
    getClientRects(){return this.isConnected&&!this.hidden?[{}]:[];}
    contains(node){return node===this||this.children.some(child=>child.contains(node))||this.attributes.includes('role="dialog"')&&this.parent?.children.includes(node); }
    closest(selector){return this.matches(selector)?this:this.parent?.closest(selector)||null;}
    querySelector(selector){return this.querySelectorAll(selector)[0]||null;}
    querySelectorAll(selector){
      if(this.attributes.includes('role="dialog"'))return (this.children.length?this.children:this.parent?.children||[]).filter(child=>child!==this&&child.matches(selector));
      return this.children.flatMap(child=>[...(child.matches(selector)?[child]:[]),...(!child.attributes.includes('role="dialog"')?child.querySelectorAll(selector):[])]);
    }
    focus(){this.focused=true;document.activeElement=this;}
    setSelectionRange(start,end){this.selectionStart=start;this.selectionEnd=end;}
    click(){if(!this.disabled)return this.onclick?.({target:this,currentTarget:this});}
  }
  for(const id of ['dialog-root','browser-approval','browser-title','browser-target','browser-step','browser-description','browser-allow','browser-deny','toast','view','react-root'])nodes.set(id,new Element(id));
  const browserApproval=nodes.get('browser-approval'),browserDialog=new Element('browser-dialog','section','role="dialog" aria-modal="true" aria-labelledby="browser-title"');
  browserApproval.children=[browserDialog];browserDialog.parent=browserApproval;
  browserDialog.children=['browser-title','browser-target','browser-step','browser-description','browser-deny','browser-allow'].map(id=>nodes.get(id));
  for(const child of browserDialog.children)child.parent=browserDialog;
  nodes.get('browser-allow').tag=nodes.get('browser-deny').tag='button';
  browserApproval.hidden=true;
  const tools={
    list:async()=>({tools:[{type:'builtin',name:'browser',inputSchema:{properties:{action:{enum:['newTab']}}}}]}),
    pending:async sessionId=>{pendingCalls.push(sessionId);return {approval:null};},
    resolve:async(id,choice)=>{resolutions.push({id,choice});return {ok:true};},
    execute:async(name,args,options)=>{toolCalls.push({name,args,options});return {status:'success'};}
  };
  const forbidden=()=>{throw new Error('Credential storage or clipboard must not be used');};
  const fileWrites=[];
  const aicode={tools,fs:{mkdir:async()=>({ok:true}),write:async(path,text)=>{fileWrites.push({path,text});return {ok:true};}},invoke:async(handler,args)=>{
    calls.push({handler,args:clone(args)});
    if(handlers[handler])return handlers[handler](args);
    if(handler==='ui.cancelLogin')return {cancelled:true};
    if(handler==='ui.openSite')return {url:site.baseUrl};
    throw new Error('Unexpected handler '+handler);
  },ui:{onBack:async callback=>{listeners.set('back',callback);}},clipboard:{read:forbidden,write:forbidden}};
  const document={activeElement:null,querySelector:selector=>selector.startsWith('#')?nodes.get(selector.slice(1))||null:[...nodes.values()].flatMap(node=>node.querySelectorAll(selector))[0]||null,addEventListener:(name,callback)=>listeners.set(name,callback),documentElement:{style:{setProperty(){}}}};
  document.activeElement=nodes.get('view');
  const window={aicode,crypto:{randomUUID},innerHeight:800,checkinApp:{mount(){}},addEventListener(){}};
  Object.defineProperties(window,{localStorage:{get:forbidden},sessionStorage:{get:forbidden}});
  class FormData {
    constructor(form) {
      this.values=new Map();
      for(const field of form.parent.children) {
        const name=field.attributes.match(/\bname="([^"]*)"/)?.[1];
        if(!name || field.disabled || field.attributes.includes('type="checkbox"') && !field.attributes.includes('checked'))continue;
        this.values.set(name,field.value);
      }
    }
    get(name){return this.values.get(name) ?? null;}
    has(name){return this.values.has(name);}
  }
  const context=vm.createContext({window,document,URL,Date,console,FormData,confirm:text=>{confirmations.calls.push(text);return confirmations.answer;},setTimeout:(fn,delay)=>{timers.set(++timerId,{fn,delay});return timerId;},clearTimeout:id=>timers.delete(id),setInterval:forbidden,clearInterval(){}});
  const exported=script.replace('  load();\n}());',`  globalThis.page={model,renderStats,renderLoginDialog,renderAccountForm,renderGateway,filteredGatewayLogs,authorizeAccount,closeDialog,showDialog,captureLogin,saveLogin,openInAiCode,authorizationFields,siteCard,accountCard,onClick,dismiss,watchBrowserApprovals,get login(){return loginDialog;}};\n}());`);
  assert.notEqual(exported,script,'test harness must replace only startup');
  new vm.Script(exported,{filename:'config.html'}).runInContext(context);
  const page=context.page;page.model.state=state();
  return {page,tools,calls,resolutions,pendingCalls,toolCalls,nodes,timers,listeners,handlers,confirmations,document,fileWrites,
    open(accountId='main'){page.renderLoginDialog(page.model.state.sites[0],page.model.state.sites[0].accounts.find(item=>item.id===accountId));return page.login;},
    node:id=>nodes.get(id),
    async poll(){const entry=[...timers].find(([,timer])=>timer.delay===350||timer.delay===600);assert.ok(entry,'approval poll is scheduled');timers.delete(entry[0]);await entry[1].fn();await flush();},
    changeAccount(id){const node=nodes.get('login-account');node.value=id;node.onchange({target:node});},
    typeName(value){const node=nodes.get('login-name');node.value=value;node.oninput({target:node});}
  };
}

test('dialog has an accessible name, receives initial focus, traps Tab, and restores focus',()=>{
  const f=pageFixture(),trigger=f.node('view');
  f.page.showDialog('Focused settings','<button id="first-action" type="button">First</button><button id="last-action" type="button">Last</button>');
  const dialog=f.node('dialog-root').querySelector('[role="dialog"]');
  assert.equal(dialog.getAttribute('aria-labelledby'),'plugin-dialog-title');
  assert.match(f.node('dialog-root').innerHTML,/id="plugin-dialog-title">Focused settings/);
  assert.equal(f.document.activeElement.getAttribute('data-action'),'dialog-close','the dialog close control receives initial focus');
  let prevented=false;f.listeners.get('keydown')({key:'Tab',shiftKey:true,preventDefault(){prevented=true;}});
  assert.equal(prevented,true);assert.equal(f.document.activeElement.id,'last-action');
  prevented=false;f.listeners.get('keydown')({key:'Tab',shiftKey:false,preventDefault(){prevented=true;}});
  assert.equal(prevented,true);assert.equal(f.document.activeElement.getAttribute('data-action'),'dialog-close');
  f.page.closeDialog();assert.equal(f.document.activeElement,trigger);
});

test('mobile floating-window action keeps its label, hit area and re-syncs after async mount',()=>{
  assert.ok(appBundle.includes('pocket'));
  assert.ok(appBundle.includes('\\u60AC\\u6D6E\\u7A97'));
  assert.match(html,/ui\.overlayToggle/);
  assert.match(html,/overlayEnabled \? '关闭悬浮窗' : '开启悬浮窗'/);
  assert.match(html,/new MutationObserver\(syncOverlayButton\)/);
  assert.match(html,/overlayButton\.disabled = !model\.state/);
  assert.match(html,/aria-pressed/);
  assert.match(glassTheme,/\.gateway-config \.hero > \.row \.btn\.soft/);
  assert.match(glassTheme,/min-width: 78px/);
  assert.doesNotMatch(glassTheme,/\.hero > \.row \.btn\.soft \{ width: 40px; overflow: hidden; padding: 0; font-size: 0;/);
});

test('dashboard reward sparkline uses the real seven-day ledger history',()=>{
  const f=pageFixture();
  f.page.model.state.today='2026-12-15';
  f.page.model.state.ledger=[
    {date:'2026-12-09',reward:2},
    {date:'2026-12-11',reward:3},
    {date:'2026-12-15',reward:4},
    {date:'2026-12-15',reward:'invalid'},
    {date:'2026-12-08',reward:100}
  ];
  const markup=f.page.renderStats();
  const path=markup.match(/class="stat-area" d="([^"]+)"/)[1];
  assert.match(path,/M4,33/);
  assert.match(path,/L47\.333333333333336,23\.5/);
  assert.match(path,/L134,14/);
  assert.match(markup,/近 7 日 · 奖励趋势/);
});

test('gateway request logs filter by status and text, and export only through the metadata handler',async()=>{
  const f=pageFixture();
  f.page.model.state.settings={port:18947,strategy:'order',defaultSiteId:'',autoStart:false};
  for(const item of f.page.model.state.sites[0].accounts)item.models=['gpt-safe'];
  f.page.model.state.gateway={running:true,baseUrl:'http://127.0.0.1:18947/v1',active:0,requests:2,failed:1,usage:{totalTokens:5,reported:1},modelCount:1,lastModelMs:40,averageMs:40,recent:[
    {requestId:'req-success',at:'2026-12-15T10:00:00Z',method:'POST',path:'/v1/chat/completions',model:'gpt-safe',status:200,ok:true,ms:40,tokens:5,inputTokens:3,outputTokens:2,siteName:'Demo',accountName:'Main'},
    {requestId:'req-failed',at:'2026-12-15T10:01:00Z',method:'POST',path:'/v1/responses',model:'claude-fast',status:502,ok:false,ms:70,siteName:'Other',accountName:'Backup'}
  ]};
  f.page.renderGateway();
  assert.match(f.node('view').innerHTML,/req-success/);
  assert.match(f.node('view').innerHTML,/req-failed/);
  assert.doesNotMatch(f.node('view').innerHTML,/Bearer\s+(?:secret|[a-z0-9_-]{20,})/i);
  f.page.model.requestStatus='failed';
  assert.deepEqual(f.page.filteredGatewayLogs(f.page.model.state.gateway.recent).map(item=>item.requestId),['req-failed']);
  f.page.model.requestStatus='all';f.page.model.requestSearch='claude';
  assert.deepEqual(f.page.filteredGatewayLogs(f.page.model.state.gateway.recent).map(item=>item.requestId),['req-failed']);
  const search=f.node('request-search');search.value='claude';search.selectionStart=3;search.oninput({target:search});
  assert.equal(f.document.activeElement.id,'request-search');
  assert.equal(f.document.activeElement.selectionStart,3);
  assert.match(f.node('view').innerHTML,/<details class="request-log-item"/);
  await f.page.onClick({target:{closest:selector=>selector==='[data-tab]'?null:{dataset:{action:'export-requests'},disabled:false}}});
  assert.equal(f.calls.at(-1).handler,'ui.exportRequests');
  assert.equal(f.calls.at(-1).args.logs.length,1);
});

test('inline page JavaScript compiles and login entry copy preserves manual input',()=>{
  assert.ok(script);new vm.Script(script,{filename:'config.html'});
  const {page}=pageFixture();
  assert.match(page.siteCard(site),/抓取登录态/);
  assert.match(page.accountCard(site,account),/更新登录态/);
  assert.match(page.authorizationFields(site,account,true),/data-action="capture-login"/);
  const fresh=page.authorizationFields(site,{name:'Draft'},false);
  assert.doesNotMatch(fresh,/data-action="capture-login"/);
  assert.match(fresh,/先自行保存或取消此表单/);
  assert.match(fresh,/name="credential"/);
  assert.match(html,/HttpOnly/);
  assert.doesNotMatch(html,/不要从浏览器存储、开发者工具或网络请求中提取凭据/);
});

test('saving context policy resolves sites from current page state',async()=>{
  let update;
  const f=pageFixture({'ui.updateSiteOptions':async args=>{update=args;return state();}});
  f.page.renderGateway();
  const button={dataset:{action:'save-context'},disabled:false};
  await f.page.onClick({target:{closest:selector=>selector==='[data-action]'?button:null}});
  assert.deepEqual(JSON.parse(JSON.stringify(update)),{siteId:'demo',options:{contextPolicy:{enabled:false,maxInputTokens:20000,keepRecent:8,maxToolResultChars:4000}}});
});

test('Sub2API Cookie account edits preserve authType when credentials are left blank',async()=>{
  const cookieAccount={...account,authType:'cookie'};
  const f=pageFixture({'ui.saveAccount':async()=>({account:cookieAccount,state:state()})});
  f.page.renderAccountForm(site,cookieAccount);
  assert.equal(f.node('field-authType').value,'cookie');
  assert.match(f.node('dialog-root').innerHTML,/<select id="field-authType" name="authType">/);
  assert.doesNotMatch(f.node('dialog-root').innerHTML,/<input type="hidden" name="authType"/);
  f.node('field-name').value='Renamed';
  f.node('field-modelKey').value='fixture-model-key';
  const form=f.node('account-form');
  form.querySelector=selector=>f.node('dialog-root').querySelector(selector);
  form.reset=()=>{};
  await form.onsubmit({preventDefault(){},currentTarget:form});
  const saved=f.calls.find(item=>item.handler==='ui.saveAccount').args;
  assert.equal(saved.account.authType,'cookie');
  assert.equal(saved.account.name,'Renamed');
  assert.equal(saved.account.userId,'7');
  assert.equal(saved.account.routed,true);
  assert.equal(saved.credential,'');
  assert.equal(saved.modelKey,'fixture-model-key');
});

test('Sub2API manual authorization can explicitly switch Cookie to bearer; new accounts default to bearer',async()=>{
  const f=pageFixture({'ui.saveAccount':async()=>({account,state:state()})});
  f.page.authorizeAccount(site,{...account,authType:'cookie'});
  assert.equal(f.node('field-authType').value,'cookie');
  f.node('field-authType').value='bearer';
  f.node('field-credential').value='fixture-panel-token';
  const form=f.node('auth-form');
  form.querySelector=selector=>f.node('dialog-root').querySelector(selector);
  form.reset=()=>{};
  await form.onsubmit({preventDefault(){},currentTarget:form});
  const saved=f.calls.find(item=>item.handler==='ui.saveAccount').args;
  assert.equal(saved.account.authType,'bearer');
  assert.equal(saved.credential,'fixture-panel-token');
  f.page.renderAccountForm(site,null);
  assert.equal(f.node('field-authType').value,'bearer');
});

test('capture approval wording accounts for host policy without auto-resolving requests',async()=>{
  const f=pageFixture({'ui.captureLogin':async()=>capture()});
  const d=f.open();
  assert.match(f.node('dialog-root').innerHTML,/如提示授权，请逐次选择允许或拒绝/);
  assert.doesNotMatch(html,/每次浏览器操作都需|每次请求都需单独选择/);
  await f.page.captureLogin(d);
  assert.equal(f.resolutions.length,0);
  assert.ok(d.capture);
});

test('capture preview requires explicit save and sends only the capture handle',async()=>{
  const f=pageFixture({'ui.captureLogin':async()=>capture(),'ui.saveLogin':async()=>({account,state:state()})});
  const d=f.open();const before=clone(f.page.model.state);
  await f.page.captureLogin(d);
  const request=f.calls.find(item=>item.handler==='ui.captureLogin').args;
  assert.deepEqual({...request,sessionId:'random'},{siteId:'demo',accountId:'main',sessionId:'random',confirmed:true});
  assert.match(request.sessionId,/^plugin:lianghuan2191-hub\.checkin-gateway:capture-[a-f0-9-]+$/);
  assert.deepEqual(clone(f.page.model.state),before);
  assert.equal(f.calls.filter(item=>item.handler==='ui.saveLogin').length,0);
  const preview=f.node('login-preview').innerHTML;
  for(const text of ['Demo','Main · main','Logged in','用户 ID：7','bearer','$12.50','确认保存'])assert.ok(preview.includes(text),text);
  assert.equal(f.node('login-save').disabled,false);
  await f.page.saveLogin(d);
  assert.deepEqual(f.calls.find(item=>item.handler==='ui.saveLogin').args,{captureId:'capture-1',confirmed:true,name:''});
  assert.equal(f.page.login,null);
  assert.equal(f.node('dialog-root').innerHTML,'');
  assert.ok(f.calls.every(item=>['ui.captureLogin','ui.saveLogin'].includes(item.handler)));
});

test('new account requires nickname and preview never fills a credential or nickname field',async()=>{
  const f=pageFixture({'ui.captureLogin':async()=>capture('new','',{name:'<img src=x onerror=alert(1)>',siteName:'<b>Demo</b>'}),'ui.saveLogin':async()=>({account,state:state()})});
  const d=f.open();f.changeAccount('');
  await f.page.captureLogin(d);assert.equal(f.calls.length,0);
  f.typeName('  New local name  ');await f.page.captureLogin(d);
  assert.equal(f.node('login-name').value,'  New local name  ');
  assert.match(f.node('login-preview').innerHTML,/&lt;img/);
  assert.doesNotMatch(f.node('login-preview').innerHTML,/<img/);
  assert.equal(f.node('field-credential'),undefined);
  f.typeName('');assert.equal(f.node('login-save').disabled,true);
  await f.page.saveLogin(d);assert.equal(f.calls.filter(item=>item.handler==='ui.saveLogin').length,0);
  f.typeName('New local name');await f.page.saveLogin(d);
  assert.deepEqual(f.calls.find(item=>item.handler==='ui.saveLogin').args,{captureId:'new',confirmed:true,name:'New local name'});
});

test('each matching approval requires an explicit choice; other sessions and duplicate clicks are ignored',async()=>{
  const pendingCapture=deferred(), resolving=deferred();
  const f=pageFixture({'ui.captureLogin':()=>pendingCapture.promise});const d=f.open();
  const work=f.page.captureLogin(d);await flush();
  const sessionId=f.calls.find(item=>item.handler==='ui.captureLogin').args.sessionId;
  let approval={id:'other',sessionId:'plugin:other',toolName:'browser'};
  f.tools.pending=async session=>{f.pendingCalls.push(session);return {approval};};
  await f.poll();assert.equal(f.node('browser-approval').hidden,true);assert.equal(f.resolutions.length,0);
  approval={id:'list',sessionId,toolName:'browser',title:'列出标签页',summary:'listTabs'};
  await f.poll();assert.equal(f.node('browser-approval').hidden,false);assert.equal(f.resolutions.length,0);
  assert.equal(f.document.activeElement.id,'browser-deny');
  f.tools.resolve=async(id,choice)=>{f.resolutions.push({id,choice});return resolving.promise;};
  const click=f.node('browser-allow').onclick;const first=click();await click();assert.equal(f.resolutions.length,1);
  resolving.resolve({ok:true});await first;
  await f.poll();assert.equal(f.node('browser-approval').hidden,true);
  approval={id:'evaluate',sessionId,toolName:'browser',title:'读取所选站点',summary:'evaluate'};
  await f.poll();assert.equal(f.resolutions.length,1);
  await f.node('browser-deny').click();
  assert.deepEqual(f.resolutions,[{id:'list',choice:'once'},{id:'evaluate',choice:'reject'}]);
  assert.ok(f.pendingCalls.every(id=>id===sessionId));
  pendingCapture.reject(new Error('用户拒绝本次浏览器操作'));await work;
  assert.match(f.node('login-error').textContent,/未保存/);
  assert.equal(f.node('login-save').disabled,true);
  assert.equal(f.node('browser-approval').hidden,true);
});

test('closing during capture rejects shown approval and cancels a late capture without affecting a new dialog',async()=>{
  const pending=deferred();const f=pageFixture({'ui.captureLogin':()=>pending.promise});const d=f.open();
  const work=f.page.captureLogin(d);await flush();const sessionId=f.calls[0].args.sessionId;
  f.tools.pending=async()=>({approval:{id:'approval',sessionId}});await f.poll();
  f.page.closeDialog();await flush();
  assert.deepEqual(f.resolutions,[{id:'approval',choice:'reject'}]);
  const next=f.open('second');
  pending.resolve(capture('late'));await work;
  assert.equal(f.page.login,next);assert.equal(next.capture,null);
  assert.deepEqual(f.calls.filter(item=>item.handler==='ui.cancelLogin').map(item=>item.args),[{captureId:'late'}]);
  assert.equal(f.calls.filter(item=>item.handler==='ui.saveLogin').length,0);
});

test('a pending approval arriving after close is rejected instead of shown',async()=>{
  const pending=deferred(),approval=deferred();const f=pageFixture({'ui.captureLogin':()=>pending.promise});
  const work=f.page.captureLogin(f.open());await flush();const sessionId=f.calls[0].args.sessionId;
  f.tools.pending=()=>approval.promise;const polling=f.poll();
  f.page.closeDialog();approval.resolve({approval:{id:'late-approval',sessionId}});await polling;
  assert.equal(f.node('browser-approval').hidden,true);
  assert.deepEqual(f.resolutions,[{id:'late-approval',choice:'reject'}]);
  pending.resolve(capture('late'));await work;
});

test('changing targets discards an in-flight result and never saves it to a different account',async()=>{
  const first=deferred();let count=0;
  const f=pageFixture({'ui.captureLogin':async args=>++count===1?first.promise:capture('second-result',args.accountId)});
  const d=f.open(),work=f.page.captureLogin(d);await flush();
  f.changeAccount('second');await f.page.captureLogin(d);
  const current=d.capture;first.resolve(capture('old'));await work;
  assert.equal(d.capture,current);assert.equal(d.capture.preview.accountId,'second');
  assert.deepEqual(f.calls.filter(item=>item.handler==='ui.cancelLogin').map(item=>item.args),[{captureId:'old'}]);
  assert.notEqual(f.calls[0].args.sessionId,f.calls[1].args.sessionId);
  f.changeAccount('main');await flush();assert.equal(d.capture,null);
  assert.equal(f.node('login-save').disabled,true);
  assert.ok(f.calls.some(item=>item.handler==='ui.cancelLogin'&&item.args.captureId==='second-result'));
});

test('retry cancels previous preview before capture and duplicate capture/save calls do not race',async()=>{
  const second=deferred(),saving=deferred();let count=0;
  const f=pageFixture({'ui.captureLogin':async()=>++count===1?capture('first'):second.promise,'ui.saveLogin':()=>saving.promise});
  const d=f.open();await f.page.captureLogin(d);
  const retry=f.page.captureLogin(d);await f.page.captureLogin(d);await flush();
  assert.deepEqual(f.calls.map(item=>item.handler),['ui.captureLogin','ui.cancelLogin','ui.captureLogin']);
  assert.deepEqual(f.calls[1].args,{captureId:'first'});
  second.resolve(capture('second'));await retry;
  const save=f.page.saveLogin(d);await f.page.saveLogin(d);
  assert.equal(f.node('login-account').disabled,true);
  assert.equal(f.node('login-capture').disabled,true);
  assert.equal(f.node('login-open').disabled,true);
  assert.ok(f.node('dialog-root').querySelectorAll('[data-action="dialog-close"]').every(button=>button.disabled));
  assert.equal(f.page.closeDialog(),false);
  f.changeAccount('second');assert.equal(d.accountId,'main');
  await f.page.captureLogin(d);assert.equal(count,2);
  assert.equal(f.calls.filter(item=>item.handler==='ui.saveLogin').length,1);
  saving.resolve({account,state:state()});await save;
  assert.equal(f.page.login,null);
});

test('capture/save failures and expired previews leave existing authorization untouched',async()=>{
  const f=pageFixture({'ui.captureLogin':async()=>{throw new Error('未找到受支持的登录字段');}});
  const d=f.open(),before=clone(f.page.model.state);await f.page.captureLogin(d);
  assert.equal(f.node('login-capture').disabled,false);assert.equal(d.capture,null);
  f.handlers['ui.captureLogin']=async()=>capture('expired','main',{expiresAt:Date.now()-1});
  await f.page.captureLogin(d);await f.page.saveLogin(d);await flush();
  assert.equal(f.calls.filter(item=>item.handler==='ui.saveLogin').length,0);
  assert.match(f.node('login-error').textContent,/预览已失效/);
  f.handlers['ui.captureLogin']=async()=>capture('failure');
  f.handlers['ui.saveLogin']=async()=>{throw new Error('账号校验失败');};
  await f.page.captureLogin(d);await f.page.saveLogin(d);
  assert.equal(d.capture,null);assert.equal(d.saving,false);
  assert.match(f.node('login-error').textContent,/未保存。账号校验失败/);
  assert.ok(f.calls.some(item=>item.handler==='ui.cancelLogin'&&item.args.captureId==='failure'));
  assert.deepEqual(clone(f.page.model.state),before);
});

test('mismatched preview is cancelled, never displayed or saved',async()=>{
  const f=pageFixture({'ui.captureLogin':async()=>capture('wrong','second',{siteId:'other'})});const d=f.open();
  await f.page.captureLogin(d);await f.page.saveLogin(d);
  assert.equal(f.node('login-preview').innerHTML,'');assert.equal(d.capture,null);
  assert.match(f.node('login-error').textContent,/不一致/);
  assert.deepEqual(f.calls.filter(item=>item.handler==='ui.cancelLogin').map(item=>item.args),[{captureId:'wrong'}]);
  assert.equal(f.calls.filter(item=>item.handler==='ui.saveLogin').length,0);
});

test('capture unsupported hosts do not call backend; original browser entry only opens a tab',async()=>{
  const f=pageFixture();const d=f.open();delete f.tools.pending;
  await f.page.captureLogin(d);assert.equal(f.calls.length,0);
  f.tools.pending=async()=>({approval:null});
  await f.page.openInAiCode(site);
  assert.deepEqual(f.calls.map(item=>item.handler),['ui.openSite']);
  assert.equal(f.toolCalls.length,1);
  assert.deepEqual(clone(f.toolCalls[0].args),{action:'newTab',url:site.baseUrl});
  assert.match(f.toolCalls[0].options.sessionId,/^plugin:lianghuan2191-hub\.checkin-gateway:open-/);
});

test('import browser button reuses openInAiCode and does not capture automatically',async()=>{
  const f=pageFixture();f.open();await f.node('login-open').click();
  assert.deepEqual(f.calls.map(item=>item.handler),['ui.openSite']);
  assert.equal(f.toolCalls[0].args.action,'newTab');
  assert.equal(f.page.login.capture,null);
});

test('closing a completed preview cancels it once, while cancellation failure blocks that retry',async()=>{
  const f=pageFixture({'ui.captureLogin':async()=>capture('completed')});
  const d=f.open();await f.page.captureLogin(d);f.page.closeDialog();f.page.closeDialog();await flush();
  assert.deepEqual(f.calls.filter(item=>item.handler==='ui.cancelLogin').map(item=>item.args),[{captureId:'completed'}]);
  const next=f.open();await f.page.captureLogin(next);
  f.handlers['ui.cancelLogin']=async()=>{throw new Error('backend unavailable');};
  await f.page.captureLogin(next);
  assert.equal(f.calls.filter(item=>item.handler==='ui.captureLogin').length,2);
  assert.match(f.node('login-error').textContent,/旧预览未能取消/);
  assert.equal(next.capture,null);
});

test('site with no accounts starts a new account; entry delegation preserves unsaved form on refusal',async()=>{
  const f=pageFixture();f.page.model.state.sites[0].accounts=[];
  const d=f.open();assert.equal(d.accountId,'');assert.equal(f.node('login-save').disabled,true);
  f.page.model.state=state();
  f.page.showDialog('手动授权','<form id="auth-form"><input id="field-credential" value="draft"><button id="import-entry" data-action="capture-login" data-site="demo" data-account="main">导入</button></form>');
  f.confirmations.answer=false;
  await f.page.onClick({target:f.node('import-entry')});
  assert.equal(f.node('field-credential').value,'draft');assert.equal(f.page.login,null);
  f.confirmations.answer=true;
  await f.page.onClick({target:f.node('import-entry')});
  assert.equal(f.page.login.accountId,'main');assert.equal(f.node('field-credential'),undefined);
  assert.equal(f.calls.length,0);assert.equal(f.confirmations.calls.length,2);
});

test('opening a browser is mutually exclusive with capture and still asks before newTab',async()=>{
  const execution=deferred();const f=pageFixture();f.open();
  f.tools.execute=async(name,args,options)=>{f.toolCalls.push({name,args,options});return execution.promise;};
  const opening=f.page.openInAiCode(site);await flush();
  await f.page.captureLogin(f.page.login);assert.deepEqual(f.calls.map(item=>item.handler),['ui.openSite']);
  const sessionId=f.toolCalls[0].options.sessionId;
  f.tools.pending=async()=>({approval:{id:'open',sessionId}});await f.poll();
  assert.equal(f.resolutions.length,0);
  assert.match(f.node('browser-description').textContent,/只打开网页，不读取浏览器登录信息/);
  await f.node('browser-deny').click();execution.resolve({code:'TOOL_USER_REJECTED'});await opening;
  assert.deepEqual(f.resolutions,[{id:'open',choice:'reject'}]);assert.equal(f.node('browser-approval').hidden,true);
});

test('overlay action is disabled when dashboard state is unavailable without calling the host',async()=>{
  const f=pageFixture();
  f.page.model.state=null;
  const button={dataset:{action:'pocket'},disabled:false};
  await f.page.onClick({target:{closest:selector=>selector==='[data-action]'?button:null}});
  assert.equal(f.calls.length,0);
  assert.match(f.node('toast').textContent,/签到数据尚不可用/);
});

test('gateway stop asks with fresh active request count before calling stop',async()=>{
  const calls=[];
  const gateway={running:true,baseUrl:'http://127.0.0.1:18947/v1',active:2,requests:3,failed:0,usage:{totalTokens:1,reported:1},modelCount:1};
  const f=pageFixture({
    'ui.gateway':async args=>{calls.push(clone(args));return args.action==='status'?{gateway}:{gateway:{...gateway,active:0}};},
    'ui.state':async()=>state()
  });
  f.page.model.state.gateway={running:true,active:0};
  await f.page.onClick({target:{closest:selector=>selector==='[data-action]'?{dataset:{action:'gw-stop'},disabled:false}:null}});
  assert.deepEqual(calls.map(item=>item.action),['status','stop']);
  assert.equal(calls[1].confirmedActive,2);
  assert.equal(f.confirmations.calls[0],'停止会中断 2 个正在转发的请求，继续？');
});

test('Escape denies a visible approval first, then closes the import dialog',async()=>{
  const pending=deferred();const f=pageFixture({'ui.captureLogin':()=>pending.promise});
  const work=f.page.captureLogin(f.open());await flush();const sessionId=f.calls[0].args.sessionId;
  f.tools.pending=async()=>({approval:{id:'escape',sessionId}});await f.poll();
  f.listeners.get('keydown')({key:'Escape',preventDefault(){}});await flush();
  assert.deepEqual(f.resolutions,[{id:'escape',choice:'reject'}]);assert.ok(f.page.login);
  f.listeners.get('back')();assert.equal(f.page.login,null);
  pending.reject(new Error('cancelled'));await work;
});
