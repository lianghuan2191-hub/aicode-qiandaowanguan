'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const {readOutputs,readTree}=require('../build.cjs');
const {verify}=require('../scripts/verify-dist.cjs');
const root=path.resolve(__dirname,'..');

test('build emits version, timestamp and source hash metadata',()=>{
  const info=JSON.parse(fs.readFileSync(path.join(root,'dist/build-info.json'),'utf8'));
  const manifest=JSON.parse(fs.readFileSync(path.join(root,'plugin.json'),'utf8'));
  assert.equal(info.version,manifest.version);
  assert.ok(Number.isFinite(Date.parse(info.builtAt)));
  assert.match(info.sourceHash,/^[a-f0-9]{64}$/);
  const main=fs.readFileSync(path.join(root,'dist/main.js'),'utf8');
  const config=fs.readFileSync(path.join(root,'dist/pages/config.html'),'utf8');
  const overlay=fs.readFileSync(path.join(root,'dist/pages/overlay.html'),'utf8');
  assert.ok(main.includes(info.sourceHash));
  assert.ok(config.includes('v'+info.version));
  assert.ok(config.includes(info.builtAt));
  assert.ok(overlay.includes(info.version));
  assert.match(overlay,/上游上下文保护配置/);
  assert.match(overlay,/<details class="usage-card" id="usageDetails">/);
  assert.match(overlay,/clip-path:circle\(50% at 50% 50%\)/);
  assert.match(overlay,/class="orb-core"/);
  assert.match(overlay,/color:#f5fcff;font-size:11px;line-height:13px;font-weight:850/);
  assert.match(overlay,/conic-gradient\(from 220deg,#b5f6ff/);
  assert.doesNotMatch(overlay,/id="close"/);
  assert.doesNotMatch(overlay,/aicode\.overlay\.close/);
  assert.ok(!main.includes('__BUILD_TIME__'));
  assert.ok(!config.includes('__SOURCE_HASH__'));
});

test('dist verification rejects missing, extra and changed artifacts without rebuilding',()=>{
  const outputs=readOutputs();
  verify(outputs);
  for(const name of ['dist/context.js','dist/pages/config.html','dist/pages/assets/app.js',
    'schemas/state.input.json','skills/checkin-gateway/SKILL.md','icons/mark.png']){
    const copy=new Map(outputs);
    copy.delete(name);
    assert.throws(()=>verify(copy),{message:`Missing ${name}`});
    copy.set(name,Buffer.from('changed'));
    assert.throws(()=>verify(copy),{message:`${name} differs from build`});
    const extra=`${name}.extra`;
    assert.throws(()=>verify(new Map(outputs).set(extra,Buffer.alloc(0))),{message:`Unexpected ${extra}`});
  }
});

test('all JavaScript and inline page scripts parse without executing them',()=>{
  const files=readOutputs();
  for(const dir of ['src','scripts','tests']) readTree(dir,dir,files);
  files.set('build.cjs',fs.readFileSync(path.join(root,'build.cjs')));
  for(const [filename,data] of files){
    if(data && /\.(?:js|cjs)$/.test(filename)) new vm.Script(data.toString('utf8'),{filename});
  }
  for(const filename of ['dist/pages/config.html','dist/pages/overlay.html']){
    const html=files.get(filename).toString('utf8');
    let count=0;
    for(const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)){
      if(/\bsrc\s*=/i.test(match[1]) || !match[2].trim()) continue;
      new vm.Script(match[2],{filename,lineOffset:html.slice(0,match.index).split('\n').length-1});
      count++;
    }
    assert.ok(count,`No inline script in ${filename}`);
  }
});

test('manifest references packaged files and registered handlers',()=>{
  const {runtime,icon,contributes}=require('../plugin.json');
  const outputs=readOutputs();
  function file(name){
    const data=outputs.get(name);
    assert.ok(data?.length,`Missing or empty manifest file: ${name}`);
    return data;
  }
  function handler(handlers,name){
    assert.ok(Object.hasOwn(handlers,name) && typeof handlers[name]==='function',`Missing handler: ${name}`);
  }
  file(runtime.entry);
  const api=require(path.join(root,runtime.entry));
  file(icon);
  file(contributes.configPage);
  for(const surface of contributes.overlay.surfaces) file(surface.page);
  for(const entry of contributes.uiEntries){
    if(entry.handler) handler(api.uiHandlers,entry.handler);
    else file(entry.page);
  }
  for(const skill of contributes.skills) file(skill.file);
  for(const tool of contributes.tools){
    JSON.parse(file(tool.inputSchema).toString('utf8'));
    handler(api.toolHandlers,tool.handler);
  }
  for(const hook of contributes.hooks) handler(api.hookHandlers,hook.handler);
});
