'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const root = __dirname;
const source = path.join(root, 'src');
const dist = path.join(root, 'dist');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'plugin.json'), 'utf8'));
const generatedAt = new Date().toISOString();

function copyTree(from, to) {
  fs.mkdirSync(to, {recursive: true});
  for (const entry of fs.readdirSync(from, {withFileTypes: true})) {
    const sourcePath = path.join(from, entry.name);
    const targetPath = path.join(to, entry.name);
    if (entry.isDirectory()) copyTree(sourcePath, targetPath);
    else fs.copyFileSync(sourcePath, targetPath);
  }
}

function sourceHash() {
  const files = [];
  function walk(dir, relative = '') {
    for (const entry of fs.readdirSync(dir, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = path.join(relative, entry.name);
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, rel);
      else files.push([rel, fs.readFileSync(full)]);
    }
  }
  walk(source);
  const hash = crypto.createHash('sha256');
  for (const [name, data] of files) {
    hash.update(name);
    hash.update('\0');
    hash.update(data);
    hash.update('\0');
  }
  return hash.digest('hex');
}

fs.rmSync(dist, {recursive: true, force: true});
copyTree(path.join(source, 'runtime'), dist);
copyTree(path.join(source, 'pages'), path.join(dist, 'pages'));
copyTree(path.join(source, 'schemas'), path.join(root, 'schemas'));
copyTree(path.join(source, 'skills'), path.join(root, 'skills'));
copyTree(path.join(source, 'icons'), path.join(root, 'icons'));

const info = {
  version: String(manifest.version),
  builtAt: generatedAt,
  sourceHash: sourceHash()
};
fs.writeFileSync(path.join(dist, 'build-info.json'), JSON.stringify(info, null, 2) + '\n');

for (const file of [path.join(dist, 'main.js'), path.join(dist, 'pages/config.html'), path.join(dist, 'pages/overlay.html')]) {
  let text = fs.readFileSync(file, 'utf8');
  text = text.replaceAll('__PLUGIN_VERSION__', info.version).replaceAll('__BUILD_TIME__', info.builtAt).replaceAll('__SOURCE_HASH__', info.sourceHash);
  fs.writeFileSync(file, text);
}
console.log(`Built checkin-gateway ${info.version} at ${info.builtAt} (${info.sourceHash.slice(0, 12)})`);
