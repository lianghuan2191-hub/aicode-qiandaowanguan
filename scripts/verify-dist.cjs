'use strict';

const assert = require('node:assert/strict');
const {planBuild, readOutputs} = require('../build.cjs');

function verify(actual) {
  const metadata = actual.get('dist/build-info.json');
  assert.ok(metadata, 'Missing dist/build-info.json');
  const {builtAt, version, sourceHash} = JSON.parse(metadata.toString('utf8'));
  assert.ok(Number.isFinite(Date.parse(builtAt)) && new Date(builtAt).toISOString() === builtAt, 'Invalid dist build time');
  const {info, files} = planBuild(builtAt);
  assert.equal(version, info.version, 'dist version differs from plugin manifest');
  assert.equal(sourceHash, info.sourceHash, 'dist source hash is stale');
  for (const [name, data] of files) {
    assert.ok(actual.has(name), `Missing ${name}`);
    const found = actual.get(name);
    assert.ok(data === null ? found === null : Buffer.isBuffer(found) && data.equals(found), `${name} differs from build`);
  }
  for (const name of actual.keys()) assert.ok(files.has(name), `Unexpected ${name}`);
  return info;
}

if (require.main === module) {
  const info = verify(readOutputs());
  console.log(`Verified dist ${info.version} (${info.sourceHash.slice(0, 12)})`);
}

module.exports = {verify};
