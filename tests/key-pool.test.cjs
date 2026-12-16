'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  MAX_KEYS,
  MAX_COOLDOWN_MS,
  normalizeSiteKeys,
  providerKeySecretRef,
  eligibleKeys,
  classifyFailure,
  pickKey,
  estimateContextMetrics
} = require('../src/runtime/key-pool');

const site = {
  id: 'alpha',
  enabled: true,
  upstreamProtocol: 'openai',
  clientProfile: 'native'
};

function account(id, extra = {}) {
  return {
    id,
    name: id.toUpperCase(),
    modelKeySaved: true,
    vaultRef: `vault-${id}`,
    models: ['gpt-a', 'gpt-b'],
    enabled: true,
    ...extra
  };
}

test('legacy model keys migrate stably and idempotently', () => {
  const accounts = [account('one'), account('two')];
  const first = normalizeSiteKeys(site, accounts);
  const second = normalizeSiteKeys({...site, modelKeys: first}, accounts);
  assert.deepEqual(first, second);
  assert.equal(first.length, 2);
  assert.equal(first[0].id, 'legacy-one');
  assert.equal(first[0].label, 'ONE');
  assert.equal(first[0].legacy, true);
  assert.equal(first[0].secretRef, 'vault-one.models');
  assert.equal(first[1].secretRef, 'vault-two.models');
});

test('legacy metadata isolates model credentials from auth credentials', () => {
  const keys = normalizeSiteKeys(site, [account('one', {vaultRef: 'abc123', credentialSaved: true})]);
  assert.equal(keys[0].credentialType, 'model');
  assert.equal(keys[0].accountId, 'one');
  assert.equal(providerKeySecretRef(site, keys[0]), 'abc123.models');
  assert.notEqual(keys[0].secretRef, 'abc123');
  assert.equal(Object.hasOwn(keys[0], '_credential'), false);
  assert.equal(Object.hasOwn(keys[0], 'secret'), false);
});

test('explicit model-token reuse routes the encrypted account bearer credential', () => {
  const reused = account('token-user', {modelKeySaved:false,useLoginTokenForModels:true,credentialSaved:true,authType:'bearer',vaultRef:'vault-token'});
  const keys = normalizeSiteKeys(site,[reused]);
  assert.equal(keys.length,1);
  assert.equal(keys[0].secretRef,'vault-token');
  assert.equal(keys[0].credentialType,'login-token');
  assert.deepEqual(normalizeSiteKeys({...site,modelKeys:keys},[reused]),keys);
  assert.equal(normalizeSiteKeys(site,[{...reused,credentialSaved:false}]).length,0);
  assert.equal(normalizeSiteKeys(site,[{...reused,authType:'cookie'}]).length,0);
});

test('legacy secretRef always points to the existing account model key path', () => {
  const keys = normalizeSiteKeys({...site, modelKeys: [
    {id: 'legacy-one', legacy: true, legacyAccountId: 'one', secretRef: 'provider.alpha.legacy-one'}
  ]}, [account('one', {vaultRef: 'vault-one'})]);
  assert.equal(keys[0].secretRef, 'vault-one.models');
  assert.equal(keys[0].legacyAccountId, 'one');
  assert.equal(providerKeySecretRef(site, keys[0]), 'vault-one.models');
});

test('explicit keys are accepted, receive safe defaults, and validate bounds', () => {
  const keys = normalizeSiteKeys({...site, modelKeys: [{id: 'new-key', label: 'New', models: ['gpt-a']}]}, []);
  assert.equal(keys[0].secretRef, 'provider.alpha.new-key');
  assert.equal(keys[0].protocol, 'openai');
  assert.equal(keys[0].clientProfile, 'native');
  assert.equal(keys[0].weight, 1);
  assert.equal(keys[0].priority, 0);
  assert.throws(() => normalizeSiteKeys({...site, modelKeys: [{id: 'bad/id'}]}, []), /ID/);
  assert.throws(() => normalizeSiteKeys({...site, modelKeys: [{id: 'bad', secretRef: 'bad ref'}]}, []), /secretRef/);
  assert.throws(() => normalizeSiteKeys({...site, modelKeys: [{id: 'bad', weight: 0}]}, []), /weight/);
  assert.throws(() => normalizeSiteKeys({...site, modelKeys: [{id: 'bad', cooldownUntil: -1}]}, []), /cooldownUntil/);
  assert.throws(() => normalizeSiteKeys({...site, modelKeys: [{id: 'bad', failureCount: -1}]}, []), /failureCount/);
  assert.throws(() => normalizeSiteKeys({...site, modelKeys: [{id: 'bad', label: 'x'.repeat(121)}]}, []), /label/);
  assert.throws(() => normalizeSiteKeys({...site, modelKeys: [{id: 'bad', protocol: 'ftp'}]}, []), /protocol/);
  assert.throws(() => normalizeSiteKeys({...site, modelKeys: [{id: 'bad', clientProfile: 'other'}]}, []), /clientProfile/);
  assert.throws(() => normalizeSiteKeys({...site, modelKeys: [{id: 'bad', priority: -1}]}, []), /priority/);
  assert.throws(() => normalizeSiteKeys({...site, modelKeys: [{id: 'a', secretRef: 'provider.alpha.same'}, {id: 'b', secretRef: 'provider.alpha.same'}]}, []), /secretRef/);
  const tooMany = Array.from({length: MAX_KEYS + 1}, (_, index) => ({id: `key-${index}`}));
  assert.throws(() => normalizeSiteKeys({...site, modelKeys: tooMany}, []), /最多/);
});

test('model filtering respects allow-list and cooldown/invalid state', () => {
  const keys = normalizeSiteKeys({...site, modelKeys: [
    {id: 'allowed', routed:true, models: ['gpt-a']},
    {id: 'unrestricted', routed:true},
    {id: 'other', routed:true, models: ['gpt-b']},
    {id: 'cool', routed:true, models: ['gpt-a'], cooldownUntil: 200},
    {id: 'invalid', routed:true, models: ['gpt-a'], invalid: true}
  ]}, []);
  assert.deepEqual(eligibleKeys(site, keys, 'gpt-a', {now: 100}).map(key => key.id), ['allowed', 'unrestricted']);
  assert.deepEqual(eligibleKeys(site, keys, 'gpt-b', {now: 100}).map(key => key.id), ['unrestricted', 'other']);
  assert.deepEqual(eligibleKeys({...site, enabled: false}, keys, 'gpt-a', {now: 100}), []);
  const legacyKeys = normalizeSiteKeys(site, [
    account('legacy-one', {models: ['gpt-a']}),
    account('legacy-off', {models: ['gpt-a'], enabled: false})
  ]);
  assert.deepEqual(eligibleKeys(site, legacyKeys, 'gpt-a').map(key => key.id), ['legacy-one']);
});

test('failure classification handles invalid, bounded cooldown, and finite transient retry', () => {
  const invalid = classifyFailure(401, {now: 1000});
  assert.deepEqual(invalid, {kind: 'invalid', retryable: false, invalid: true, cooldownUntil: null, maxRetries: 0});
  const limited = classifyFailure(429, {now: 1000, retryAfter: 999999});
  assert.equal(limited.kind, 'cooldown');
  assert.equal(limited.cooldownUntil, 1000 + MAX_COOLDOWN_MS);
  assert.equal(classifyFailure(429, {now: 1000, retryAfter: 3}).cooldownUntil, 4000);
  const transient = classifyFailure(503, {now: 1000});
  assert.equal(transient.kind, 'transient');
  assert.equal(transient.maxRetries, 2);
  assert.ok(transient.cooldownUntil > 1000);
  assert.equal(classifyFailure(400).kind, 'nonretryable');
});

test('key selection strategies are deterministic', () => {
  const keys = [
    {id: 'first', routed:true, priority: 3, weight: 1, latencyMs: 30},
    {id: 'second', routed:true, priority: 1, weight: 2, latencyMs: 10},
    {id: 'third', routed:true, priority: 1, weight: 1, latencyMs: 20}
  ];
  assert.equal(pickKey(keys, 'order', 1).id, 'first');
  assert.equal(pickKey(keys, 'order', 0).id, 'first');
  assert.equal(pickKey(keys, 'round', 0).id, 'first');
  assert.equal(pickKey(keys, 'round', 1).id, 'second');
  assert.equal(pickKey(keys, 'round', 4).id, 'second');
  assert.equal(pickKey(keys, 'round', -1).id, 'third');
  assert.equal(pickKey(keys, 'priority', 0).id, 'second');
  assert.equal(pickKey(keys, 'priority', 1).id, 'third');
  assert.equal(pickKey(keys, 'weighted', 0).id, 'first');
  assert.equal(pickKey(keys, 'weighted', 1).id, 'second');
  assert.equal(pickKey(keys, 'weighted', 2).id, 'second');
  assert.equal(pickKey(keys, 'weighted', 3).id, 'third');
  assert.equal(pickKey(keys, 'latency', 0).id, 'second');
  assert.equal(pickKey([], 'order', 0), null);
});

test('context metrics expose estimates but no context content', () => {
  const result = estimateContextMetrics({messages: [
    {role: 'system', content: 'rules'},
    {role: 'user', content: 'hello'},
    {role: 'tool', content: 'result'}
  ]}, {maxInputTokens: 100});
  assert.equal(result.itemCount, 3);
  assert.equal(result.systemCount, 1);
  assert.equal(result.toolResultCount, 1);
  assert.equal(result.withinBudget, true);
  assert.equal(Object.hasOwn(result, 'content'), false);
});

test('metadata serialization never includes secret values', () => {
  const keys = normalizeSiteKeys({...site, modelKeys: [{id: 'safe', secret: 'DO_NOT_COPY', apiKey: 'DO_NOT_COPY'}]}, []);
  const serialized = JSON.stringify(keys);
  assert.equal(serialized.includes('DO_NOT_COPY'), false);
  assert.equal(serialized.includes('"secret"'), false);
  assert.equal(serialized.includes('"apiKey"'), false);
});
