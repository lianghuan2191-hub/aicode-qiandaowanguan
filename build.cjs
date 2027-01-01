'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const manifest = require('./plugin.json');

const targets = new Map([
  ['runtime', 'dist'], ['pages', 'dist/pages'],
  ['schemas', 'schemas'], ['skills', 'skills'], ['icons', 'icons']
]);

function readTree(directory, prefix = '', files = new Map()) {
  const full = path.join(__dirname, directory);
  const stat = fs.lstatSync(full);
  if (stat.isDirectory()) {
    if (prefix) files.set(prefix, null);
    for (const name of fs.readdirSync(full).sort((a, b) => a.localeCompare(b, 'en'))) {
      readTree(`${directory}/${name}`, prefix ? `${prefix}/${name}` : name, files);
    }
  } else if (stat.isFile()) {
    files.set(prefix, fs.readFileSync(full));
  } else {
    throw new Error(`Not a regular file or directory: ${directory}`);
  }
  return files;
}

function readOutputs() {
  const files = new Map();
  for (const name of ['dist', 'schemas', 'skills', 'icons']) readTree(name, name, files);
  return files;
}

function planBuild(builtAt) {
  const source = readTree('src');
  const hash = crypto.createHash('sha256');
  const files = new Map();
  for (const [name, data] of source) {
    if (data !== null) hash.update(name).update('\0').update(data).update('\0');
    const [dir, ...rest] = name.split('/');
    if (!targets.has(dir)) continue;
    const output = [targets.get(dir), ...rest].join('/');
    if (files.has(output)) throw new Error(`Duplicate build target: ${output}`);
    files.set(output, data);
  }
  for (const dir of targets.keys()) {
    if (source.get(dir) !== null) throw new Error(`Missing source directory: src/${dir}`);
  }
  const info = {version: String(manifest.version), builtAt, sourceHash: hash.digest('hex')};
  files.set('dist/build-info.json', Buffer.from(JSON.stringify(info, null, 2) + '\n'));
  for (const name of ['dist/main.js', 'dist/pages/config.html', 'dist/pages/overlay.html']) {
    const text = files.get(name).toString('utf8');
    files.set(name, Buffer.from(text.replaceAll('__PLUGIN_VERSION__', info.version)
      .replaceAll('__BUILD_TIME__', info.builtAt).replaceAll('__SOURCE_HASH__', info.sourceHash)));
  }
  return {info, files};
}

if (require.main === module) {
  const {info, files} = planBuild(new Date().toISOString());
  fs.rmSync(path.join(__dirname, 'dist'), {recursive: true, force: true});
  for (const [name, data] of files) {
    const file = path.join(__dirname, name);
    if (data === null) fs.mkdirSync(file, {recursive: true});
    else fs.writeFileSync(file, data);
  }
  console.log(`Built checkin-gateway ${info.version} at ${info.builtAt} (${info.sourceHash.slice(0, 12)})`);
}

module.exports = {planBuild, readOutputs, readTree};
