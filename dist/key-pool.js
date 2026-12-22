'use strict';

const MAX_KEYS = 32;
const MAX_MODELS = 300;
const MAX_COOLDOWN_MS = 15 * 60 * 1000;
const TRANSIENT_COOLDOWN_MS = 1000;
const TRANSIENT_RETRIES = 2;
const PROTOCOLS = new Set(['auto', 'openai', 'responses', 'anthropic']);
const CLIENT_PROFILES = new Set(['native', 'codex', 'claude']);
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function siteId(site) {
  const id = typeof site === 'string' ? site : site?.id;
  if (typeof id !== 'string' || !/^[\w-]{1,80}$/.test(id)) throw new Error('站点标识无效');
  return id;
}

function safeId(value, field = 'Key ID') {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,79}$/.test(value)) throw new Error(`${field}无效`);
  return value;
}

function safeText(value, field, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\r\n\x00]/.test(value)) throw new Error(`${field}无效`);
  return value.trim();
}

function optionalText(value, field, max) {
  if (value == null || value === '') return '';
  return safeText(value, field, max);
}

function numberInRange(value, field, min, max, fallback) {
  if (value == null || value === '') return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${field}无效`);
  return value;
}

function optionalBoolean(value, field, fallback) {
  if (value == null) return fallback;
  if (typeof value !== 'boolean') throw new Error(`${field}无效`);
  return value;
}

function normalizeModels(value) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > MAX_MODELS) throw new Error('模型名单无效');
  const result = [];
  const seen = new Set();
  for (const model of value) {
    const name = safeText(model, '模型名', 200);
    if (!seen.has(name)) {
      seen.add(name);
      result.push(name);
    }
  }
  return result;
}

function normalizeSecretRef(value, fallback) {
  if (value == null || value === '') return fallback;
  const ref = safeText(value, 'secretRef', 256);
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(ref)) throw new Error('secretRef无效');
  return ref;
}

function stateValue(source, health, key) {
  return source[key] ?? health?.[key];
}

function latencyValue(value) {
  if (value == null || value === Infinity) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isSafeInteger(value) || value < 0) throw new Error('latencyMs无效');
  return value;
}

function normalizeKey(raw, defaults = {}) {
  if (!isRecord(raw)) throw new Error('模型 Key 配置必须是对象');
  const id = safeId(raw.id ?? defaults.id);
  const secretRef = normalizeSecretRef(raw.secretRef, defaults.secretRef || `provider.${defaults.siteId}.${id}`);
  const health = isRecord(raw.health) ? raw.health : {};
  const protocol = raw.protocol ?? defaults.protocol ?? 'auto';
  const clientProfile = raw.clientProfile ?? defaults.clientProfile ?? 'native';
  if (typeof protocol !== 'string' || !PROTOCOLS.has(protocol)) throw new Error('模型 Key protocol 无效');
  if (typeof clientProfile !== 'string' || !CLIENT_PROFILES.has(clientProfile)) throw new Error('模型 Key clientProfile 无效');
  const cooldownUntil = numberInRange(stateValue(raw, health, 'cooldownUntil'), 'cooldownUntil', 0, Number.MAX_SAFE_INTEGER, 0);
  const failureCount = numberInRange(stateValue(raw, health, 'failureCount'), 'failureCount', 0, 1000, 0);
  const lastFailureAt = numberInRange(stateValue(raw, health, 'lastFailureAt'), 'lastFailureAt', 0, Number.MAX_SAFE_INTEGER, 0);
  const lastFailureStatus = numberInRange(stateValue(raw, health, 'lastFailureStatus'), 'lastFailureStatus', 0, 999, 0);
  const latencyMs = latencyValue(raw.latencyMs ?? health.latencyMs);
  const key = {
    id,
    label: optionalText(raw.label, 'label', 120) || id,
    enabled: optionalBoolean(raw.enabled, 'enabled', true),
    legacy: optionalBoolean(raw.legacy, 'legacy', defaults.legacy === true),
    source: optionalText(raw.source, 'source', 80) || (defaults.legacy ? 'legacy-account' : 'configured'),
    accountId: optionalText(raw.accountId ?? raw.legacyAccountId ?? defaults.accountId, 'accountId', 80),
    legacyAccountId: optionalText(raw.legacyAccountId ?? (defaults.legacy ? defaults.accountId : ''), 'legacyAccountId', 80),
    ownerAccountId: optionalText(raw.ownerAccountId ?? defaults.ownerAccountId, 'ownerAccountId', 80),
    routed: optionalBoolean(raw.routed, 'routed', optionalBoolean(raw.legacy, 'legacy', defaults.legacy === true) ? defaults.accountRouted === true : true),
    credentialType: defaults.credentialType === 'login-token' ? 'login-token' : 'model',
    secretRef,
    protocol,
    clientProfile,
    strategy: ['order', 'round', 'priority', 'weighted', 'latency'].includes(raw.strategy) ? raw.strategy : '',
    weight: numberInRange(raw.weight, 'weight', 1, 100, 1),
    priority: numberInRange(raw.priority, 'priority', 0, 10000, 0),
    models: normalizeModels(raw.models ?? raw.modelNames ?? raw.modelList ?? defaults.models),
    invalid: optionalBoolean(raw.invalid, 'invalid', false) || optionalBoolean(health.invalid, 'invalid', false),
    missingSecret: optionalBoolean(raw.missingSecret, 'missingSecret', false),
    disabledReason: optionalText(raw.disabledReason, 'disabledReason', 200),
    cooldownUntil,
    failureCount,
    lastFailureAt,
    lastFailureStatus,
    latencyMs,
    stats: isRecord(raw.stats) ? {
      success: numberInRange(raw.stats.success, 'stats.success', 0, Number.MAX_SAFE_INTEGER, 0),
      failed: numberInRange(raw.stats.failed, 'stats.failed', 0, Number.MAX_SAFE_INTEGER, 0),
      inputTokens: numberInRange(raw.stats.inputTokens, 'stats.inputTokens', 0, Number.MAX_SAFE_INTEGER, 0),
      outputTokens: numberInRange(raw.stats.outputTokens, 'stats.outputTokens', 0, Number.MAX_SAFE_INTEGER, 0),
      totalTokens: numberInRange(raw.stats.totalTokens, 'stats.totalTokens', 0, Number.MAX_SAFE_INTEGER, 0),
      lastLatencyMs: latencyValue(raw.stats.lastLatencyMs),
      lastUsedAt: numberInRange(raw.stats.lastUsedAt, 'stats.lastUsedAt', 0, Number.MAX_SAFE_INTEGER, 0),
      lastErrorType: optionalText(raw.stats.lastErrorType, 'stats.lastErrorType', 80)
    } : {success: 0, failed: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, lastLatencyMs: latencyMs, lastUsedAt: 0, lastErrorType: ''}
  };
  if (key.legacy) key.legacy = true;
  return key;
}

function accountSecretRef(site, account) {
  const vaultRef = typeof account?.vaultRef === 'string' && account.vaultRef ? account.vaultRef : `${site.id}.${account.id}`;
  return account.useLoginTokenForModels && account.credentialSaved === true && account.authType !== 'cookie' ? vaultRef : `${vaultRef}.models`;
}

function legacyKeyFor(site, account) {
  const id = account.modelKeyId || (account.id.startsWith('legacy-') ? account.id : `legacy-${account.id}`);
  const latencyMs = account.generationLatencyMs ?? account.latencyMs ?? null;
  return normalizeKey({
    id,
    label: account.name || id,
    legacy: true,
    source: 'legacy-account',
    accountId: account.id,
    legacyAccountId: account.id,
    routed: account.routed !== false,
    secretRef: accountSecretRef(site, account),
    credentialType: account.useLoginTokenForModels && account.credentialSaved === true && account.authType !== 'cookie' ? 'login-token' : 'model',
    protocol: site.upstreamProtocol,
    clientProfile: site.clientProfile,
    models: account.models,
    priority: 100,
    latencyMs,
    enabled: account.enabled !== false
  }, {siteId: site.id, accountId: account.id, legacy: true, accountRouted: account.routed !== false,
    credentialType:account.useLoginTokenForModels && account.credentialSaved === true && account.authType !== 'cookie' ? 'login-token' : 'model'});
}

/** Return metadata-only model keys, migrating each saved account key idempotently. */
function normalizeSiteKeys(siteInput, normalizedAccounts) {
  if (!isRecord(siteInput)) throw new Error('站点配置必须是对象');
  const id = siteId(siteInput);
  const accounts = Array.isArray(normalizedAccounts) ? normalizedAccounts : (Array.isArray(siteInput.accounts) ? siteInput.accounts : []);
  const configured = siteInput.modelKeys == null ? [] : siteInput.modelKeys;
  if (!Array.isArray(configured)) throw new Error('modelKeys 必须是数组');
  const keys = [];
  const ids = new Set();
  const refs = new Set();
  const defaults = {siteId: id, protocol: siteInput.upstreamProtocol, clientProfile: siteInput.clientProfile};
  const accountById = new Map(accounts.filter(account => isRecord(account) && typeof account.id === 'string').map(account => [account.id, account]));
  for (const raw of configured) {
    if (!isRecord(raw)) throw new Error('模型 Key 配置必须是对象');
    const rawEnabled = optionalBoolean(raw.enabled, 'enabled', true);
    const rawRouted = optionalBoolean(raw.routed, 'routed', true);
    const rawLegacy = optionalBoolean(raw.legacy, 'legacy', false);
    if (raw.secretRef != null && raw.secretRef !== '') normalizeSecretRef(raw.secretRef);
    const legacyRequested = rawLegacy || (typeof raw.legacyAccountId === 'string' && raw.legacyAccountId.length > 0);
    const legacyAccount = legacyRequested ? accountById.get(raw.legacyAccountId || raw.accountId) : null;
    const hasLoginCredential = legacyAccount?.useLoginTokenForModels === true && legacyAccount.credentialSaved === true && legacyAccount.authType !== 'cookie';
    if (legacyRequested && (!legacyAccount || legacyAccount.modelKeySaved !== true && !hasLoginCredential)) continue;
    const legacyDefaults = legacyAccount && (legacyAccount.modelKeySaved === true || hasLoginCredential) ? {
      legacy: true,
      accountRouted: legacyAccount.routed !== false,
      accountId: legacyAccount.id,
      legacyAccountId: legacyAccount.id,
      secretRef: accountSecretRef({...siteInput, id}, legacyAccount),
      credentialType: hasLoginCredential ? 'login-token' : 'model',
      routed: legacyAccount.routed !== false,
      latencyMs: legacyAccount.generationLatencyMs ?? legacyAccount.latencyMs ?? null,
      models: legacyAccount.models
    } : {};
    const legacyOverrides = legacyDefaults.secretRef ? {
      legacy: true,
      accountId: legacyDefaults.accountId,
      legacyAccountId: legacyDefaults.legacyAccountId,
      secretRef: legacyDefaults.secretRef,
      credentialType: legacyDefaults.credentialType,
      routed: legacyDefaults.routed && rawRouted,
      enabled: legacyAccount.enabled !== false && rawEnabled
    } : {};
    const key = normalizeKey({...legacyDefaults, ...raw, ...legacyOverrides}, {...defaults, ...legacyDefaults});
    if (ids.has(key.id)) throw new Error('模型 Key ID 重复');
    if (refs.has(key.secretRef)) throw new Error('模型 Key secretRef 重复');
    ids.add(key.id);
    refs.add(key.secretRef);
    keys.push(key);
  }
  for (const account of accounts) {
    if (!isRecord(account) || account.modelKeySaved !== true && !(account.useLoginTokenForModels === true && account.credentialSaved === true && account.authType !== 'cookie')) continue;
    if (keys.some(key => key.legacy && key.legacyAccountId === account.id)) continue;
    const legacy = legacyKeyFor({...siteInput, id}, account);
    if (ids.has(legacy.id)) continue;
    if (refs.has(legacy.secretRef)) throw new Error('模型 Key secretRef 重复');
    ids.add(legacy.id);
    refs.add(legacy.secretRef);
    keys.push(legacy);
  }
  if (keys.length > MAX_KEYS) throw new Error(`模型 Key 最多 ${MAX_KEYS} 个`);
  return keys;
}

/** Resolve the vault reference only; this function never reads or returns a secret. */
function providerKeySecretRef(site, key) {
  const id = siteId(site);
  if (!isRecord(key)) throw new Error('模型 Key 无效');
  const keyId = safeId(key.id);
  return normalizeSecretRef(key.secretRef, `provider.${id}.${keyId}`);
}

function publicKey(raw, site) {
  return normalizeKey(raw, {siteId: site?.id || 'provider'});
}

/** Filter enabled, non-invalid, non-cooled keys that support model; empty models means unrestricted. */
function eligibleKeys(site, keys, model, options = {}) {
  const opts = isRecord(options) ? options : {};
  const now = Number.isSafeInteger(opts.now) && opts.now >= 0 ? opts.now : Date.now();
  if (!Array.isArray(keys)) return [];
  const siteEnabled = site?.enabled !== false;
  if (!siteEnabled || typeof model !== 'string' || !model) return [];
  return keys.map(key => publicKey(key, site)).filter(key =>
    key.enabled && key.routed && !key.invalid && !key.missingSecret && key.cooldownUntil <= now && (!key.models.length || key.models.includes(model))
  );
}

function finiteNow(value) {
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : Date.now();
}

function retryAfterMs(value, now) {
  if (typeof value === 'number' && Number.isFinite(value)) return value >= 0 && value < 1e12 ? value * 1000 : value - now;
  if (typeof value === 'string' && /^\s*\d+(?:\.\d+)?\s*$/.test(value)) return Number(value) * 1000;
  if (typeof value === 'string') {
    const date = Date.parse(value);
    if (Number.isFinite(date)) return date - now;
  }
  return 30 * 1000;
}

/** Classify an upstream failure without retaining response bodies or credentials. */
function classifyFailure(status, details = {}) {
  const code = Number(status);
  const info = isRecord(details) ? details : {};
  const now = finiteNow(info.now);
  if (code === 401) return {kind: 'invalid', retryable: false, invalid: true, cooldownUntil: null, maxRetries: 0};
  if (code === 429) {
    const cooldownMs = Math.max(1000, Math.min(MAX_COOLDOWN_MS, retryAfterMs(info.retryAfter, now)));
    return {kind: 'cooldown', retryable: true, invalid: false, cooldownMs, cooldownUntil: now + cooldownMs, maxRetries: 1};
  }
  if (code >= 500 && code <= 599) {
    return {kind: 'transient', retryable: true, invalid: false, cooldownMs: TRANSIENT_COOLDOWN_MS, cooldownUntil: now + TRANSIENT_COOLDOWN_MS, maxRetries: TRANSIENT_RETRIES};
  }
  return {kind: 'nonretryable', retryable: false, invalid: false, cooldownUntil: null, maxRetries: 0};
}

function cursorNumber(cursor) {
  if (Number.isSafeInteger(cursor)) return cursor;
  if (isRecord(cursor) && Number.isSafeInteger(cursor.index)) return cursor.index;
  return 0;
}

function modulo(value, length) {
  return ((value % length) + length) % length;
}

/** Pick metadata deterministically. Strategies: order, round, priority, weighted, latency. */
function pickKey(candidates, strategy = 'order', cursor = 0) {
  if (!Array.isArray(candidates) || !candidates.length) return null;
  const keys = candidates.map(key => publicKey(key));
  const index = cursorNumber(cursor);
  if (strategy === 'round') return keys[modulo(index, keys.length)];
  if (strategy === 'priority') {
    const highest = Math.min(...keys.map(key => key.priority));
    const matches = keys.filter(key => key.priority === highest);
    return matches[modulo(index, matches.length)];
  }
  if (strategy === 'weighted') {
    const total = keys.reduce((sum, key) => sum + key.weight, 0);
    let point = modulo(index, total);
    for (const key of keys) {
      if (point < key.weight) return key;
      point -= key.weight;
    }
  }
  if (strategy === 'latency') {
    const fastest = Math.min(...keys.map(key => key.latencyMs == null ? Infinity : key.latencyMs));
    const matches = keys.filter(key => (key.latencyMs == null ? Infinity : key.latencyMs) === fastest);
    return matches[modulo(index, matches.length)];
  }
  return keys[0];
}

function contextValue(input) {
  if (Array.isArray(input)) return input;
  if (isRecord(input) && Array.isArray(input.messages)) return input.messages;
  if (isRecord(input) && Array.isArray(input.input)) return input.input;
  return input == null ? [] : [input];
}

/** Estimate context size without returning context content. */
function estimateContextMetrics(input, options = {}) {
  const opts = isRecord(options) ? options : {};
  const value = input == null ? '' : input;
  const json = JSON.stringify(value) ?? '';
  const bytes = Buffer.byteLength(json, 'utf8');
  const items = contextValue(input);
  const toolResultCount = items.filter(item => item?.role === 'tool' || item?.type === 'function_call_output').length;
  const systemCount = items.filter(item => item?.role === 'system' || item?.role === 'developer').length;
  const estimatedTokens = Math.ceil(bytes / 4);
  const maxInputTokens = Number.isSafeInteger(opts.maxInputTokens) && opts.maxInputTokens > 0 ? opts.maxInputTokens : null;
  return {
    bytes,
    estimatedTokens,
    itemCount: items.length,
    messageCount: items.length,
    toolResultCount,
    systemCount,
    maxInputTokens,
    remainingTokens: maxInputTokens == null ? null : Math.max(0, maxInputTokens - estimatedTokens),
    withinBudget: maxInputTokens == null ? null : estimatedTokens <= maxInputTokens
  };
}

module.exports = {
  MAX_KEYS,
  MAX_COOLDOWN_MS,
  normalizeSiteKeys,
  providerKeySecretRef,
  eligibleKeys,
  classifyFailure,
  pickKey,
  estimateContextMetrics
};
