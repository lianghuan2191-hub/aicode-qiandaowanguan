'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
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
  assert.ok(!main.includes('__BUILD_TIME__'));
  assert.ok(!config.includes('__SOURCE_HASH__'));
});
