'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname,'../src/pages/overlay.html'),'utf8');
const script = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map(match => match[1]).find(text => text.includes('aicode.overlay.onMessage'));
const flush = async () => { for (let i=0;i<12;i++) await Promise.resolve(); };

function element() {
  return {hidden:false,textContent:'',innerHTML:'',title:'',offsetWidth:0,style:{},
    classList:{add(){},remove(){},toggle(){}},setAttribute(){},addEventListener(){},
    getBoundingClientRect(){return {width:48,height:42};}};
}

function overlayFixture() {
  const nodes = new Map(), listeners = new Map(), timers = new Map(), posted = [], subscriptions = [];
  let timerId = 0;
  const document = {
    hidden:false,
    getElementById(id) { if (!nodes.has(id)) nodes.set(id,element()); return nodes.get(id); },
    addEventListener(name,callback) { listeners.set(name,callback); }
  };
  const overlay = {
    onMessage(handler) {
      subscriptions.push(handler);
      return () => { const index = subscriptions.indexOf(handler); if (index >= 0) subscriptions.splice(index,1); };
    },
    postMessage:async payload => { posted.push(payload); },
    self:async () => ({width:48,height:48}),
    resize:async () => ({}),
    setDragRegion:async () => ({})
  };
  const context = vm.createContext({
    window:{addEventListener:(name,callback)=>{ listeners.set(name,callback); }},
    document,
    aicode:{overlay,invoke:async () => ({checked:0,eligible:0,running:false})},
    console,
    setTimeout:(callback,delay)=>{ const id = ++timerId; timers.set(id,{callback,delay}); return id; },
    clearTimeout:id=>{ timers.delete(id); }
  });
  new vm.Script(script,{filename:'overlay.html'}).runInContext(context);
  return {subscriptions,posted,timers,document,
    async fire(name,event) { await listeners.get(name)?.(event); await flush(); }};
}

test('invalid state payload keeps the overlay polling instead of going idle',async()=>{
  const fixture = overlayFixture();
  await flush();
  assert.equal(fixture.posted.length,1,'startup requests state once');
  const revision = fixture.posted[0].revision;
  assert.equal(fixture.subscriptions.length,1);
  fixture.subscriptions[0]({type:'state',revision,checked:null,eligible:null,running:null});
  const retries = [...fixture.timers.values()].filter(timer => timer.delay === 10000);
  assert.equal(retries.length,1,'invalid payload schedules a delayed retry');
});

test('overlay resubscribes to host messages only when restored from the page cache',async()=>{
  const fixture = overlayFixture();
  await flush();
  assert.equal(fixture.subscriptions.length,1);
  await fixture.fire('pagehide',{});
  assert.equal(fixture.subscriptions.length,0,'pagehide releases the host subscription');
  await fixture.fire('pageshow',{persisted:false});
  assert.equal(fixture.subscriptions.length,0,'a fresh load does not subscribe twice');
  await fixture.fire('pageshow',{persisted:true});
  assert.equal(fixture.subscriptions.length,1,'restored page subscribes again');
  assert.equal(fixture.posted.length,2,'restored page refreshes its state');
});
