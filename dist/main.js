'use strict';

const crypto = require('node:crypto');
const readline = require('node:readline');
const { createRelay } = require('./relay');
const { backupHandlers } = require('./webdav');
const { readBrowserLogin, loginTimeLeft, withinLoginBudget } = require('./browser-login');
const { anthropicHeaders, anthropicToChat, anthropicToChatRequest, chatToAnthropic, chatToAnthropicResponse, responsesToChatRequest } = require('./protocols');
const { trimChatInput, trimResponsesInput } = require('./context');
const { applyTurnGuard } = require('./turn-guard');
const keyPool = require('./key-pool');
let relay;
let strategy = 'order';

const PLUGIN_VERSION = '1.4.8';
const BUILD_TIME = '2027-01-01T09:40:30.052Z';
const SOURCE_HASH = 'c2e89ee706cb7f865dcca32c41d843b9a4f8e5b299c0e3dc2c25e4e1b591d6b1';
const DATA_FILE = 'data://gateway.json';
const GATEWAY_PORT = process.env.CHECKIN_GATEWAY_TEST_PORT === '0' ? 0 : 18947;
const PROVIDER_ID = 'gateway';
const DATE_FORMAT = new Intl.DateTimeFormat('sv-SE');
const LEDGER_LIMIT = 500;
const siteLocks = new Map();
const startedCheckins = new Map();
const loginCaptures = new Map();
let scheduleTimer = null;
let checkinController = new AbortController();
let checkinProgress = null;
let testHostCall = null;
let runtimeRl = null;

async function hostCall(method, params = {}) {
  if (testHostCall) return testHostCall(method, params);
  if (!runtimeRl) throw new Error('插件运行时尚未初始化');
  const id = crypto.randomBytes(12).toString('hex');
  const pending = new Promise((resolve, reject) => {
    const onLine = line => {
      let response;
      try { response = JSON.parse(line); } catch { return; }
      if (response.id !== id) return;
      runtimeRl.removeListener('line', onLine);
      clearTimeout(timer);
      if (response.error) {
        const error = new Error(response.error.message || 'AiCode host request failed');
        error.code = response.error.code;
        reject(error);
      } else resolve(response.result);
    };
    const timer = setTimeout(() => {
      runtimeRl.removeListener('line', onLine);
      reject(new Error(`AiCode host request timed out: ${method}`));
    }, 60_000);
    runtimeRl.on('line', onLine);
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  return pending;
}

if (require.main === module) {
  runtimeRl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  runtimeRl.once('close', () => { relay?.stop().catch(() => {}); });
  runtimeRl.on('line', line => {
    let request;
    try { request = JSON.parse(line); } catch { return; }
    if (!request || typeof request.id === 'undefined' || typeof request.method !== 'string') return;
    const params = request.params || {};
    let handler;
    let args = params;
    if (request.method === 'tool.invoke') { handler = toolHandlers[params.handler]; args = params.args || {}; }
    else if (request.method === 'ui.invoke') { handler = uiHandlers[params.handler]; args = params.args || {}; }
    else if (request.method === 'hook.invoke') { handler = hookHandlers[params.handler]; args = params.args || {}; }
    else if (request.method === 'overlay.message') handler = overlayMessage;
    if (typeof handler !== 'function' || (params.handler && Object.hasOwn(Object.prototype, params.handler))) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: 'METHOD_UNKNOWN', message: 'Unknown plugin method' } }) + '\n');
      return;
    }
    Promise.resolve().then(() => handler(args)).then(
      result => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: result === undefined ? null : result }) + '\n'),
      error => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: 'PLUGIN_ERROR', message: safeError(error) } }) + '\n')
    );
  });
}

function safeError(error) {
  const message = String(error && error.message || error || 'Unknown error');
  return message
    .replace(/(Bearer\s+)[^\s,;]+/ig, '$1[redacted]')
    .replace(/((?:token|password|cookie|authorization)\s*[:=]\s*)[^\s,;]+/ig, '$1[redacted]')
    .slice(0, 500);
}

function today(now = Date.now()) {
  return DATE_FORMAT.format(new Date(now));
}

function randomId() {
  return crypto.randomBytes(16).toString('hex');
}

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeSite(input) {
  if (!isRecord(input)) throw new Error('站点配置必须是对象');
  const site = Object.fromEntries(['id','name','baseUrl','family','enabled','accounts','loginUrl','profilePath','checkinStatusPath','checkinPath','checkinMethod','checkinBody','modelsBase','createdAt','upstreamProtocol','clientProfile','allowCrossProviderFallback','retryServerErrors','contextPolicy','turnGuard','keyStrategy','modelKeys','modelKeyHealth'].map(key => [key, input[key]]));
  if (typeof site.id !== 'string' || !/^[\w-]{1,80}$/.test(site.id)) throw new Error('站点标识无效');
  site.name = text(site.name, '站点名称', 100);
  let parsed;
  try { parsed = new URL(text(site.baseUrl, '站点网址', 2048)); } catch { throw new Error('请输入有效的站点网址'); }
  const loopback = parsed.hostname === 'localhost' || parsed.hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(parsed.hostname);
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash || (parsed.protocol === 'http:' && !loopback)) {
    throw new Error('站点地址必须使用 HTTPS；HTTP 仅允许本机 loopback 地址');
  }
  parsed.pathname = parsed.pathname.replace(/\/+$/, '') || '/';
  site.baseUrl = parsed.toString().replace(/\/$/, '');
  if (!site.baseUrl) site.baseUrl = `${parsed.protocol}//${parsed.host}`;
  if (!['auto', 'newapi', 'veloera', 'one-api', 'sub2api', 'custom'].includes(site.family || 'auto')) throw new Error('站点类型不受支持');
  site.family = site.family || 'auto';
  if (site.family === 'auto' && ['xingchiapi.com','openminds.one','apifuli.com','apikey.casa','jarvisai.to'].includes(parsed.hostname)) site.family = 'sub2api';
  site.enabled = site.enabled !== false;
  site.accounts = Array.isArray(site.accounts) ? site.accounts.map(normalizeAccount) : [];
  if (site.accounts.length > 20) throw new Error('每站最多 20 个账号');
  site.upstreamProtocol = ['auto','openai','responses','anthropic'].includes(site.upstreamProtocol) ? site.upstreamProtocol || 'auto' : 'auto';
  site.clientProfile = ['native','codex','claude'].includes(site.clientProfile) ? site.clientProfile || 'native' : 'native';
  site.allowCrossProviderFallback = site.allowCrossProviderFallback === true;
  site.retryServerErrors = site.retryServerErrors === true;
  site.keyStrategy = ['order','round','priority','weighted','latency'].includes(site.keyStrategy) ? site.keyStrategy || 'priority' : 'priority';
  site.contextPolicy = normalizeContextPolicy(site.contextPolicy);
  site.turnGuard = normalizeTurnGuard(site.turnGuard);
  site.modelKeys = keyPool.normalizeSiteKeys(site, site.accounts).filter(key=>key.legacyAccountId?site.accounts.some(account=>account.id===key.legacyAccountId&&(account.modelKeySaved||account.useLoginTokenForModels&&account.credentialSaved)):true);
  site.modelKeyHealth = normalizeKeyHealth(site.modelKeyHealth);
  site.loginUrl = site.loginUrl ? normalizeSitePageUrl(site.loginUrl, site.baseUrl) : `${new URL(site.baseUrl).origin}/`;
  if (site.family === 'sub2api' && (!input.profilePath || site.profilePath === '/api/user/self')) site.profilePath = '/api/v1/auth/me';
  site.profilePath = site.profilePath ? normalizeSameOriginPath(site.profilePath) : (site.family === 'sub2api' ? '/api/v1/auth/me' : '/api/user/self');
  site.checkinStatusPath = site.checkinStatusPath ? normalizeSameOriginPath(site.checkinStatusPath) : '';
  site.checkinPath = site.checkinPath ? normalizeSameOriginPath(site.checkinPath) : '';
  // Non-custom sites use their built-in API routes; saved SPA page routes would return HTML 200.
  if (site.family !== 'custom') {
    if (site.checkinStatusPath && !looksLikeApiPath(site.checkinStatusPath)) site.checkinStatusPath = '';
    if (site.checkinPath && !looksLikeApiPath(site.checkinPath)) site.checkinPath = '';
  }
  site.checkinMethod = String(site.checkinMethod || 'POST').toUpperCase();
  if (!['GET','POST'].includes(site.checkinMethod)) throw new Error('签到仅支持 GET 或 POST');
  if (/"(?:password|token|cookie|access_token|api_?key|secret|authorization)"\s*:/i.test(JSON.stringify(site.checkinBody))) throw new Error('自定义请求体不能包含凭据');
  if (site.checkinMethod === 'GET' && ['/api/user/self', '/api/status', '/api/v1', '/api/v1/auth/me', '/api/user/check_in_status'].includes(site.checkinPath.split('?')[0].replace(/\/$/, ''))) throw new Error('自定义 GET 签到路径与只读状态接口冲突');
  if (site.checkinBody && !isRecord(site.checkinBody)) throw new Error('自定义签到请求体必须是 JSON 对象');
  site.checkinBody = site.checkinBody || null;
  site.modelsBase = site.modelsBase ? normalizeSameOriginUrl(site.modelsBase, site.baseUrl) : (/\/v1$/.test(new URL(site.baseUrl).pathname) ? site.baseUrl : `${site.baseUrl}/v1`);
  if (site.family === 'sub2api' && site.modelsBase === `${site.baseUrl}/api/v1/models`) site.modelsBase = `${site.baseUrl}/v1`;
  if (site.checkinMethod === 'GET' && site.checkinBody) throw new Error('GET 签到不能携带请求体');
  if (site.checkinMethod === 'GET' && site.checkinPath) {
    const claim = routePath(site.checkinPath);
    if ([site.profilePath, site.checkinStatusPath, new URL(modelUrl(site)).pathname].some(path => path && routePath(path) === claim)) {
      throw new Error('自定义 GET 签到路径与只读接口冲突');
    }
  }
  site.createdAt = Number(site.createdAt) || Date.now();
  return site;
}

function normalizeContextPolicy(input) {
  const value = isRecord(input) ? input : {};
  return {enabled:value.enabled===true,maxInputTokens:Number.isSafeInteger(value.maxInputTokens)&&value.maxInputTokens>=256?Math.min(value.maxInputTokens,200000):0,
    keepRecent:Number.isSafeInteger(value.keepRecent)?Math.max(1,Math.min(value.keepRecent,100)):8,
    maxToolResultChars:Number.isSafeInteger(value.maxToolResultChars)?Math.max(256,Math.min(value.maxToolResultChars,100000)):12000};
}

function normalizeTurnGuard(input) {
  const value = isRecord(input) ? input : {};
  const integer = (name, fallback, min, max) => Number.isSafeInteger(value[name]) ? Math.max(min, Math.min(max, value[name])) : fallback;
  const mode = ['turns','handoff','tokens','calls'].includes(value.mode) ? value.mode : 'turns';
  const maxTurns = integer('maxTurns',85,20,98);
  const callFoldMaxTurns = integer('callFoldMaxTurns',80,20,200);
  return {
    enabled:value.enabled===true,
    mode,
    maxTurns,
    keepRecentTurns:integer('keepRecentTurns',30,4,Math.max(4,maxTurns-5)),
    handoffKeepTurns:integer('handoffKeepTurns',12,4,Math.max(4,maxTurns-5)),
    tokenBudget:integer('tokenBudget',260000,10000,300000),
    foldStep:integer('foldStep',50000,10000,80000),
    rotateTurns:integer('rotateTurns',75,15,85),
    callFoldEnabled:value.callFoldEnabled!==false,
    callFoldMaxTurns,
    callFoldKeepTurns:integer('callFoldKeepTurns',20,15,Math.max(15,Math.min(45,callFoldMaxTurns-10))),
    callTokenBudget:integer('callTokenBudget',240000,100000,320000),
    maxDigestChars:integer('maxDigestChars',18000,2000,60000),
    logCompactions:value.logCompactions!==false
  };
}

function normalizeKeyHealth(input) {
  const value = isRecord(input) ? input : {};
  const daily = isRecord(value.daily) ? value.daily : {};
  return {daily:Object.fromEntries(Object.entries(daily).filter(([key])=>key.length===10&&key[4]==='-'&&key[7]==='-').slice(-30).map(([key,item])=>[key,
    {requests:Number.isSafeInteger(item?.requests)?Math.max(0,item.requests):0,success:Number.isSafeInteger(item?.success)?Math.max(0,item.success):0,
      failed:Number.isSafeInteger(item?.failed)?Math.max(0,item.failed):0,inputTokens:Number.isSafeInteger(item?.inputTokens)?Math.max(0,item.inputTokens):0,
      outputTokens:Number.isSafeInteger(item?.outputTokens)?Math.max(0,item.outputTokens):0,totalTokens:Number.isSafeInteger(item?.totalTokens)?Math.max(0,item.totalTokens):0,
      reportedUsage:Number.isSafeInteger(item?.reportedUsage)?Math.max(0,item.reportedUsage):0}]))};
}

function normalizeAccount(input) {
  if (!isRecord(input)) throw new Error('账号配置必须是对象');
  if (typeof input.id !== 'string' || !/^[\w-]{1,80}$/.test(input.id)) throw new Error('账号标识无效');
  const authType = input.authType === 'cookie' ? 'cookie' : 'bearer';
  const credentialSaved = input.credentialSaved === true;
  const modelKeySaved = input.modelKeySaved === true;
  const useLoginTokenForModels = input.useLoginTokenForModels === true && authType === 'bearer' && credentialSaved;
  const account = {
    id: input.id,
    name: text(input.name, '账号名称', 100),
    userId: input.userId == null ? '' : checkedUserId(input.userId),
    authType,
    credentialSaved,
    modelKeySaved,
    useLoginTokenForModels,
    modelKeyId: typeof input.modelKeyId==='string'&&/^[a-zA-Z0-9_-]{1,80}$/.test(input.modelKeyId)?input.modelKeyId:'',
    routed: input.routed === true && (modelKeySaved || useLoginTokenForModels),
    latencyMs: finite(input.generationLatencyMs),
    catalogLatencyMs: finite(input.catalogLatencyMs ?? input.latencyMs),
    generationLatencyMs: finite(input.generationLatencyMs),
    vaultRef: /^[a-f0-9]{32}$/.test(input.vaultRef || '') ? input.vaultRef : '',
    enabled: input.enabled !== false,
    checkedDate: String(input.checkedDate || '').slice(0, 10),
    lastBalance: finite(input.lastBalance),
    totalIncome: finite(input.totalIncome) || 0,
    balanceUpdatedAt: Number(input.balanceUpdatedAt) || 0,
    lastError: typeof input.lastError === 'string' ? input.lastError.slice(0, 300) : '',
    models: Array.isArray(input.models) ? input.models.filter(model => typeof model === 'string').slice(0, 300) : [],
    createdAt: Number(input.createdAt) || Date.now()
  };
  return account;
}

function checkedUserId(value) {
  const id = String(value).trim();
  if (id.length > 120 || /[\r\n\x00]/.test(id)) throw new Error('用户 ID 无效');
  return id;
}

function text(value, name, max) {
  const result = typeof value === 'string' ? value.trim() : '';
  if (!result || result.length > max) throw new Error(`${name}不能为空且不得超过 ${max} 个字符`);
  return result;
}

function finite(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

const CREDENTIAL_KEY = /^(?:access[_-]?token|refresh[_-]?token|id[_-]?token|token|api[_-]?key|apikey|key|password|passwd|cookie|session|session[_-]?id|jwt|auth|authorization|credential|credentials|(?:client[_-]?)?secret)$/i;

function hasCredentialQuery(url) {
  return [...url.searchParams.keys()].some(key => CREDENTIAL_KEY.test(key));
}

function hasCredentialFragment(hash) {
  const text = String(hash || '').replace(/^#/, '');
  if (!text) return false;
  return text.split(/[&;]/).some(part => {
    const name = part.split('=')[0];
    try { return CREDENTIAL_KEY.test(decodeURIComponent(name).trim()); } catch { return false; }
  });
}

function normalizeSameOriginPath(value) {
  const path = String(value || '').trim();
  if (!path.startsWith('/') || path.startsWith('//') || /[\r\n]/.test(path) || path.length > 500) throw new Error('签到接口路径必须以单个 / 开头');
  const parsed = new URL(path, 'https://checkin.invalid');
  if (parsed.origin !== 'https://checkin.invalid' || parsed.pathname.startsWith('//') || parsed.username || parsed.password) throw new Error('签到接口必须与站点同源');
  if (hasCredentialQuery(parsed)) throw new Error('接口路径不能包含凭据参数');
  return parsed.pathname + parsed.search;
}

function normalizeSitePageUrl(value, baseUrl) {
  let resolved;
  try { resolved = new URL(value, `${new URL(baseUrl).origin}/`); } catch { throw new Error('登录页面地址无效'); }
  const expected = new URL(baseUrl);
  if (resolved.origin !== expected.origin || resolved.username || resolved.password || resolved.href.length > 4096 ||
      /[\r\n]/.test(resolved.href) || hasCredentialQuery(resolved) || hasCredentialFragment(resolved.hash)) {
    throw new Error('登录页面必须与站点同源，且不能包含凭据参数');
  }
  return resolved.toString();
}

function normalizeSameOriginUrl(value, origin) {
  let resolved;
  try { resolved = new URL(value, origin); } catch { throw new Error('模型接口基址无效'); }
  const expected = new URL(origin);
  if (resolved.origin !== expected.origin || resolved.username || resolved.password || resolved.hash || resolved.search) {
    throw new Error('模型接口必须与站点同源且不带查询参数');
  }
  return resolved.toString().replace(/\/$/, '');
}

async function readState() {
  try {
    const result = await hostCall('host.fs.read', { path: DATA_FILE });
    if (typeof result?.content !== 'string' || Buffer.byteLength(result.content, 'utf8') > 512 * 1024) throw new Error('本地配置读取结果无效或超过 512 KiB');
    const state = JSON.parse(result.content);
    return validateState(state);
  } catch (error) {
    const missing = /not a file|not found|no such file|NOT_FOUND|FileNotFound|不存在|ENOENT/i.test(`${error?.code || ''} ${error?.message || ''}`);
    if (missing) {
      try {
        const stat = await hostCall('host.fs.stat', { path: DATA_FILE });
        if (stat?.exists === false) return emptyState();
      } catch { /* Preserve the original read failure if existence cannot be checked. */ }
    }
    throw error;
  }
}

function emptyState() {
  return {
    version: 1,
    sites: [],
    ledger: [],
    settings: { port: GATEWAY_PORT, strategy: 'inherit', defaultSiteId: '', autoStart: false, autoCheckin: false, overlayEnabled: false, dailyTime: '08:00', notification: false, lastRunDate: '', lastRunAt: 0, lastRunStatus: 'never', allowCrossProviderFallback: false, retryServerErrors: false },
    updatedAt: Date.now()
  };
}

function validateState(input) {
  if (!isRecord(input) || !Array.isArray(input.sites)) throw new Error('本地配置格式无效，未覆盖现有数据');
  const state = emptyState();
  state.version = 1;
  if (input.sites.length > 30) throw new Error('最多 30 个站点');
  state.sites = input.sites.map(normalizeSite);
  let modelBudget = 700;
  for (const site of state.sites) for (const account of site.accounts) {
    account.models = account.models.filter(name => name.length <= 200).slice(0, Math.min(100, modelBudget));
    modelBudget -= account.models.length;
  }
  if (new Set(state.sites.map(site => site.id)).size !== state.sites.length) throw new Error('站点标识重复');
  for (const site of state.sites) {
    if (new Set(site.accounts.map(account => account.id)).size !== site.accounts.length) throw new Error(`站点 ${site.name} 的账号标识重复`);
  }
  state.ledger = (Array.isArray(input.ledger) ? input.ledger : []).filter(item => isRecord(item) && typeof item.date === 'string' && /^\d{4}-\d\d-\d\d$/.test(item.date) && typeof item.siteId === 'string' && typeof item.accountId === 'string' && typeof item.site === 'string' && typeof item.account === 'string' && finite(item.reward) !== null && finite(item.reward) >= 0).slice(0, LEDGER_LIMIT).map(item => ({
    id: typeof item.id === 'string' ? item.id.slice(0,80) : randomId(), date:item.date, at:Number(item.at)||0,
    siteId:item.siteId.slice(0,80), site:item.site.slice(0,100), accountId:item.accountId.slice(0,80), account:item.account.slice(0,100),
    reward:finite(item.reward), currency:'USD', source:typeof item.source === 'string' ? item.source.slice(0,24) : 'checkin'
  }));
  if (isRecord(input.settings)) {
    if (['inherit', 'order', 'round', 'priority', 'weighted', 'latency'].includes(input.settings.strategy)) state.settings.strategy = input.settings.strategy;
    state.settings.defaultSiteId = typeof input.settings.defaultSiteId === 'string' && state.sites.some(site => site.id === input.settings.defaultSiteId) ? input.settings.defaultSiteId : '';
    state.settings.autoStart = input.settings.autoStart === true;
    state.settings.allowCrossProviderFallback = input.settings.allowCrossProviderFallback === true;
    state.settings.retryServerErrors = input.settings.retryServerErrors === true;
    state.settings.autoCheckin = input.settings.autoCheckin === true;
    state.settings.overlayEnabled = input.settings.overlayEnabled === true;
    state.settings.dailyTime = /^([01]\d|2[0-3]):[0-5]\d$/.test(input.settings.dailyTime || '') ? input.settings.dailyTime : '08:00';
    state.settings.notification = input.settings.notification === true;
    state.settings.lastRunDate = String(input.settings.lastRunDate || '').slice(0, 10);
    state.settings.lastRunAt = Number(input.settings.lastRunAt) || 0;
    state.settings.lastRunStatus = ['never', 'running', 'success', 'failed'].includes(input.settings.lastRunStatus) ? input.settings.lastRunStatus : 'never';
  }
  state.updatedAt = Number(input.updatedAt) || Date.now();
  return state;
}

async function writeState(next) {
  const state = validateState(next);
  state.updatedAt = Date.now();
  const content = JSON.stringify(state);
  if (Buffer.byteLength(content) > 512 * 1024) throw new Error('配置超过宿主 512 KiB 读取限制，请先备份并清理历史流水或减少缓存');
  const saved = await hostCall('host.fs.write', { path: DATA_FILE, content });
  if (saved?.ok === false) throw new Error('配置保存失败');
  return state;
}

async function withState(mutator) {
  return locked('__state__', async () => {
    const state = await readState();
    const result = await mutator(state);
    await writeState(state);
    return result;
  });
}

async function loadCredential(id) {
  const result = await hostCall('host.secrets.get', { key: secretKey(id) });
  const value = typeof result === 'string' ? result : result && (result.value || result.secret);
  if (typeof value !== 'string' || !value) throw new Error('该账号尚未保存登录凭据，请在设置页添加凭据。');
  return value;
}

function validateCredential(value) {
  if (typeof value !== 'string' || !value.trim() || /[\r\n]/.test(value) || value.length > 32_000 || Buffer.byteLength(value) > 65536) throw new Error('凭据不能为空、含换行或超过 32000 字符 / 64 KiB');
}

async function saveCredential(id, value) {
  validateCredential(value);
  return locked('credential:'+id,async()=>{
    const saved = await hostCall('host.secrets.set', { key: secretKey(id), value: value.trim() });
    if (saved?.ok === false) throw new Error('凭据保存失败');
  });
}

function secretKey(id) {
  return `checkin-gateway.account.${id}`;
}

async function deleteCredential(id) {
  return locked('credential:'+id,async()=>{await hostCall('host.secrets.delete', { key: secretKey(id) });});
}

function credentialReferenced(state, id) {
  return state.sites.some(site => site.accounts.some(account =>
    account.credentialSaved && vaultId(site,account) === id || account.modelKeySaved && vaultId(site,account)+'.models' === id
  ) || site.modelKeys.some(key => !key.legacy && key.secretRef === id));
}

async function deleteUnreferencedCredential(id) {
  if (!id) return;
  return locked('credential:'+id,async()=>{
    const state = await readState();
    if (!credentialReferenced(state,id)) await hostCall('host.secrets.delete',{key:secretKey(id)});
  });
}

function panelFailure(response, label) {
  const status = response.status;
  const body = response.json;
  const reason = String(body?.reason ?? body?.code ?? '');
  const hint = String(body?.message || body?.msg || '');
  if (status === 401 || /^(?:401|INVALID_TOKEN|UNAUTHORIZED|TOKEN_(?:EXPIRED|REVOKED))$/i.test(reason) || /invalid token|token expired|登录已失效|自动续期失败/i.test(hint)) {
    return `${label}（HTTP ${status || '未知'}）· 请重新授权签到，可通过“抓取登录态”重新登录导入，或填写站点支持的面板访问令牌 / Cookie。模型 API Key 仅用于模型服务。`;
  }
  if (status === 403 || /CAPTCHA|TURNSTILE|人机验证|验证码/i.test(reason+' '+hint)) return `${label}（HTTP ${status}）· 请在网站检查账号权限或完成人工验证。`;
  if (status === 429) return `${label}（HTTP 429）· 站点限流，请稍后再试。`;
  if (status === 404 || status === 405) return `${label}（HTTP ${status}）· 请检查站点类型或自定义接口路径。`;
  if (!status) return `${label}，未收到有效响应，请检查网络或站点连接。`;
  if (!isRecord(body)) return `${label}（HTTP ${status}）· 站点未返回 JSON，请在网站检查登录或验证要求。`;
  return `${label}（HTTP ${status}）· 请检查站点授权和接口配置。`;
}

function panelOK(response, site) {
  const root = response.json;
  return response.ok && isRecord(root) && !root.error && root.success !== false && root.data?.success !== false &&
    (site.family !== 'sub2api' || root.code === undefined || root.code === 0 || root.code === '0' ||
      root.code === 'success' || root.code === 'OK');
}

function parseProfile(site, account, profile, elapsedMs) {
  const user = profile.json?.data;
  if (!panelOK(profile, site) || !isRecord(user)) throw new Error(panelFailure(profile, '读取账号资料失败'));
  const userId = user.id == null ? '' : checkedUserId(user.id);
  if (account._requireUserId) rejectLoginSecretEcho({user:String(user.username || user.display_name || user.name || account.name),userId},
    account._loginCandidates || [{authType:account.authType,credential:account._refreshToken ? JSON.stringify({accessToken:account._credential,refreshToken:account._refreshToken}) : account._credential}]);
  if (account._requireUserId && !userId) throw new Error('站点未返回账号 ID，无法安全确认登录态，请使用手动授权。');
  if (site.family === 'sub2api' || account._requireUserId) {
    if (!userId && site.profilePath === '/api/v1/auth/me') throw new Error('站点未返回面板用户 ID，无法确认账号，请检查授权。');
    if (account.userId && userId !== account.userId) throw new Error('站点返回的用户 ID 与此账号不符，请检查授权或另建账号。');
  }
  return {
    balance: finite(user.quota ?? user.remain_quota ?? user.balance),
    directBalance: user.quota == null && user.remain_quota == null,
    user: String(user.username || user.display_name || user.name || account.name).slice(0, 100),
    userId: userId || account.userId,
    checkin: checkedIn(user),
    elapsedMs,
    quotaPerUnit: profile.quotaPerUnit
  };
}

async function readStatus(site, account, signal, protocol, noRefresh = false) {
  const previousAccess=account._credential, previousRefresh=account._refreshToken;
  const started = Date.now();
  const profile = await requestJson(site, account, site.profilePath, { method: 'GET', signal, noRefresh });
  const result = parseProfile(site, account, profile, Date.now() - started);
  if (!noRefresh && !account._noPersistRefresh && (account._credential!==previousAccess || account._refreshToken!==previousRefresh)) {
    await saveCredential(vaultId(site,account),JSON.stringify({accessToken:account._credential,refreshToken:account._refreshToken}));
  }
  if (noRefresh && site.family === 'sub2api' && account._refreshToken) {
    const authCheck=await tryReadCheckinStatus(site,{...account,userId:result.userId},signal,undefined,true);
    if (authCheck.status===401) throw new Error(panelFailure({status:401,json:{reason:'INVALID_TOKEN'}},'读取签到状态失败'));
  }
  if (protocol || result.checkin === null || (site.family === 'sub2api' && result.checkin !== true) || site.checkinStatusPath) {
    const info = await tryReadCheckinStatus(site, { ...account, userId: result.userId }, signal, protocol, noRefresh);
    if (protocol || result.checkin !== true) result.checkin = info.checked;
    if (info.balance != null) { result.balance = info.balance; result.directBalance = true; }
    result.info = info;
  }
  return result;
}

function checkedIn(user) {
  for (const key of ['checked_in_today', 'checkedInToday', 'today_checked_in', 'is_checked_in', 'checkin_today', 'check_in_today', 'claimed_today', 'today_signed', 'signed_today', 'has_checked_in', 'checked_in', 'claimed', 'signedToday', 'today_checked']) {
    if (typeof user[key] === 'boolean') return user[key];
    if (user[key] === 0 || user[key] === 1) return Boolean(user[key]);
  }
  return null;
}

function quota(raw, divisor) {
  const number = finite(raw);
  return number === null ? null : number / divisor;
}

function apiError(response, fallback, account) {
  let detail = response.json?.message || response.json?.msg || response.json?.error?.message;
  if (detail && account?._credential) detail = String(detail).replaceAll(account._credential, '[redacted]');
  const status = response.status ? `（HTTP ${response.status}）` : '';
  return new Error(`${fallback}${status}${detail ? `：${String(detail).slice(0, 180)}` : ''}`);
}

function routePath(path) {
  return path.split('?')[0].replace(/\/+$/, '');
}

function looksLikeApiPath(path) {
  return /\/api(?:\/|$)/i.test(routePath(path));
}

function checkinProtocols(site) {
  const month = today().slice(0, 7);
  const zone = encodeURIComponent(DATE_FORMAT.resolvedOptions().timeZone || 'UTC');
  const user = '/api/v1/user/checkin', redeem = '/api/v1/redeem/checkin';
  const normal = { get:'/api/user/checkin', post:'/api/user/checkin' };
  const veloera = { get:'/api/user/check_in_status', post:'/api/user/check_in' };
  let pairs;
  if (site.family === 'sub2api') {
    const host = new URL(site.baseUrl).hostname;
    const calendar = host === 'apifuli.com';
    const userPair = { get:`${user}?timezone=${zone}`, post:user };
    const redeemPair = { get:`${redeem}?${calendar ? 'month='+month : 'timezone='+zone}`, post:redeem, json:calendar };
    const pro = { get:redeem+'/status', post:redeem };
    const userStatus = { get:user+'/status', post:user };
    const legacy = { get:'/api/checkin/status', post:'/api/checkin' };
    if (host === 'openminds.one') pairs = [{get:'/claim/api/status',post:'/claim/api/daily',topUp:true}];
    else if (host === 'xingchiapi.com') pairs = [{get:userPair.get,post:userPair.post,xingchi:true}];
    else if (host === 'jarvisai.to') pairs = [{get:'/perks/api/status',post:'/perks/api/checkin',jarvis:true}];
    else if (calendar || host === 'apikey.casa') pairs = [redeemPair, pro];
    else pairs = [pro, redeemPair, userPair, userStatus, legacy];
  } else if (site.family === 'custom') pairs = [];
  else if (site.family === 'veloera') pairs = [veloera];
  else pairs = [normal, veloera];

  if (site.checkinStatusPath) {
    const pair = pairs.find(p => routePath(p.get) === routePath(site.checkinStatusPath));
    return [{ ...pair, get:site.checkinStatusPath, post:site.checkinPath || pair?.post || (site.family === 'sub2api' ? '' : pairs[0]?.post) }];
  }
  if (site.checkinPath) {
    if (site.checkinMethod === 'GET') return [];
    return pairs.filter(p => p.post === routePath(site.checkinPath));
  }
  return pairs;
}

async function tryReadCheckinStatus(site, account, signal, protocol, noRefresh = false) {
  const pairs = protocol ? [protocol] : checkinProtocols(site);
  let status = 0;
  let nonJsonProblem = '';
  for (const pair of pairs) {
    if (signal?.aborted) throw new Error('签到任务已停止');
    const response = await requestJson(site, account, pair.get, {method:'GET',signal,noRefresh});
    status = response.status;

    if (status === 404 || status === 405) continue;
    if (!panelOK(response, site)) {
      if (pair.xingchi && isRecord(response.json) && String(response.json.message) === 'success') return { status, checked:null, unknown:true, problem:'站点签到接口已返回，但未返回可识别的签到状态。' };
      const problem = panelFailure(response, '读取签到状态失败');
      if (!isRecord(response.json) && status >= 200 && status < 300 && pairs.length > 1) { nonJsonProblem = problem; continue; }
      return { status, checked:null, problem };
    }
    const root = response.json;
    const data = isRecord(root.data) ? root.data : root;
    let checked = checkedIn(data) ?? (isRecord(data.stats) ? checkedIn(data.stats) : null);
    if (checked === null && isRecord(data.status)) checked = checkedIn(data.status);
    if (checked === null && pair.xingchi) {
      if (typeof data.claimed_today === 'boolean') checked = data.claimed_today;
      else if (typeof data.last_checkin_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(data.last_checkin_date)) checked = data.last_checkin_date === today();
    }
    if (checked === null && pair.jarvis && isRecord(data.checkin) && typeof data.checkin.done === 'boolean') checked = data.checkin.done;
    if (checked === null) {
      for (const key of ['check_in','checkin','done']) {
        if (typeof data[key] === 'boolean') { checked = data[key]; break; }
      }
    }
    let problem = '', unknown = false;
    if (data.enabled === false || data.admin_disabled === true) problem = '此站点暂未开放签到。';
    else if ((pair.xingchi || pair.jarvis) && checked === null) { problem = '站点未返回可识别的今日签到状态，请核对接口或在网页签到。'; unknown = true; }
    else if (data.turnstile_required || data.captcha_required || data.requires_verification) problem = '请在站点页面完成人工验证和签到。';
    else if ([data.eligible, data.tokens_met, data.can_checkin, data.can_check_in].includes(false)) problem = '当前账号暂不满足领取条件，请到站点查看。';
    let satisfied = false;
    if (pair.topUp && !problem) {
      if (typeof data.claimed_today !== 'boolean' || finite(data.balance) === null || finite(data.available) === null || data.enabled !== true) problem = '站点未返回每日领取状态，请在每日领取页手动查看。';
      else {
        checked = data.claimed_today;
        satisfied = data.claimed_today || Number(data.available) < 0.01;
        if (satisfied) problem = data.claimed_today ? '今日每日额度已领取。' : '当前余额已满，无需补领。';
      }
    }
    if (checked === null && !pair.xingchi && (data.can_check_in === true || data.can_checkin === true)) checked = false;
    if (checked === null && !problem) return { status, checked:null, unknown:true, problem:'站点未返回明确的今日签到状态，请核对接口或在网页签到。' };
    const json = pair.json || pair.xingchi || (pair.post === '/api/v1/redeem/checkin' && Array.isArray(data.rewards) && data.streak_day != null);
    return { status, checked, unknown, problem:checked === true ? '' : problem, satisfied,
      topUp:pair.topUp === true, topUpClaimed:pair.topUp === true && data.claimed_today === true,
      protocol:{ ...pair, json }, balance:pair.topUp ? finite(data.balance) : null };
  }
  return { status, checked:null, skippedMutatingRoute:!pairs.length,
    problem:nonJsonProblem || (pairs.length ? `未找到兼容的签到状态接口（HTTP ${status}），请在站点设置中填写状态和签到路径。` : '') };
}

async function refreshPanelAccount(site, account, send) {
  if (!account._refreshToken) return false;
  return locked('panel-token:'+vaultId(site,account), async () => {
    const current=account._noPersistRefresh ? {accessToken:account._credential,refreshToken:account._refreshToken} : credentialParts(await loadCredential(vaultId(site,account)));
    if (current.accessToken && (current.accessToken!==account._credential || current.refreshToken!==account._refreshToken)) {
      account._credential=current.accessToken;
      account._refreshToken=current.refreshToken;
      return true;
    }
    const origin=new URL(site.baseUrl).origin;
    const result=await send({_credential:'',authType:'none'},`${origin}/api/v1/auth/refresh`,'POST',{refresh_token:current.refreshToken},15);
    const root=result.json, data=isRecord(root?.data)?root.data:root;
    if (result.status<200 || result.status>=300 || (root?.code!==undefined && root.code!==0 && root.code!=='0') || typeof data?.access_token!=='string' || !data.access_token.trim()) return false;
    account._credential=data.access_token.trim();
    account._refreshToken=typeof data.refresh_token==='string' && data.refresh_token.trim() ? data.refresh_token.trim() : current.refreshToken;
    if (!account._noPersistRefresh && !account._deferRefreshPersist) await saveCredential(vaultId(site,account),JSON.stringify({accessToken:account._credential,refreshToken:account._refreshToken}));
    return true;
  });
}

async function requestJson(site, account, route, options = {}) {
  const extraHeaders = {};
  if (account.userId && !['custom', 'sub2api'].includes(site.family)) {
    extraHeaders[site.family === 'veloera' ? 'Veloera-User' : 'New-Api-User'] = account.userId;
  }
  const url = route.startsWith('https://') || route.startsWith('http://')
    ? normalizeSameOriginUrl(route, site.baseUrl)
    : new URL(normalizeSameOriginPath(route), `${new URL(site.baseUrl).origin}/`).toString();
  const send = async (target, requestUrl, method, body, timeout) => {
    try {
      if (target._loginDeadline) timeout = Math.min(timeout,Math.floor(loginTimeLeft(target._loginDeadline)/1000));
      const call = () => hostCall('host.http.request', {
        url:requestUrl, method, headers:{Accept:'application/json',...extraHeaders,...authHeaders(target),...(body===undefined?{}:{'Content-Type':'application/json'})},
        ...(body===undefined?{}:{body:JSON.stringify(body)}), timeout
      });
      const response = target._loginDeadline ? await withinLoginBudget(call,target._loginDeadline) : await call();
      if (response?.truncated) return {status:0,body:'站点返回内容过大'};
      const responseBody = typeof response?.body === 'string' ? (target._credential ? response.body.replaceAll(target._credential,'[redacted]') : response.body) : '';
      let json = null;
      try { json = JSON.parse(responseBody); } catch {}
      return {status:Number(response?.status)||0,body:responseBody,json,headers:response?.headers};
    } catch (error) { if (error.code === 'LOGIN_TIMEOUT') throw error; return {status:0,body:safeError(error),json:null}; }
  };
  let response = await send(account,url,options.method||'GET',options.body,options.timeout||15);
  if (options.signal?.aborted) throw new Error('签到任务已停止');
  const reason=String(response.json?.reason||response.json?.code||response.json?.message||'');
  const expired=response.status===401||/^(?:401|UNAUTHORIZED|INVALID_TOKEN|TOKEN_EXPIRED|TOKEN_REVOKED)$/i.test(reason);
  if (site.family==='sub2api' && account._refreshToken && expired && !options.noRefresh) {
    if (await refreshPanelAccount(site,account,send)) {
      response=await send(account,url,options.method||'GET',options.body,options.timeout||15);
      if (options.signal?.aborted) throw new Error('签到任务已停止');
    }
    else if (response.status) response={...response,json:{...(response.json||{}),message:'登录令牌已过期，自动续期失败；请在账号设置更新面板令牌。'}};
  }
  return {ok:response.status>=200&&response.status<300,status:response.status,json:response.json,text:response.body.slice(0,600),quotaPerUnit:quotaPerUnitFromResponse({headers:response.headers})};
}

function credentialParts(value) {
  if (typeof value !== 'string') return {accessToken:'',refreshToken:''};
  try {
    const parsed = JSON.parse(value);
    const accessToken = parsed?.accessToken ?? parsed?.access_token ?? parsed?.auth_token ?? parsed?.token;
    const refreshToken = parsed?.refreshToken ?? parsed?.refresh_token;
    if (isRecord(parsed) && typeof accessToken === 'string' && accessToken.trim()) {
      return {accessToken:accessToken.trim().replace(/^Bearer\s+/i,''),refreshToken:typeof refreshToken==='string'?refreshToken.trim():''};
    }
    if (isRecord(parsed) && ('access_token' in parsed || 'refresh_token' in parsed || 'auth_token' in parsed)) throw new Error('令牌 JSON 中缺少有效的 access_token');
  } catch (error) { if(String(error?.message||'').includes('access_token')) throw error; }
  return {accessToken:value.trim().replace(/^Bearer\s+/i,''),refreshToken:''};
}

function authHeaders(account) {
  const result = {};
  const credential = account._credential;
  if (account.authType === 'none') return result;
  if (account._forceBearer) result.Authorization = /^Bearer\s/i.test(credential) ? credential : `Bearer ${credential}`;
  else if (account._protocol === 'anthropic') {
    result['x-api-key'] = credential;
    result['anthropic-version'] = '2023-06-01';
  } else if (account.authType === 'cookie') result.Cookie = credential;
  else result.Authorization = /^Bearer\s/i.test(credential) ? credential : `Bearer ${credential}`;
  if (account._clientProfile === 'codex') { result['User-Agent']='codex_cli_rs/0.169.0'; result.originator='codex_cli_rs'; }
  else if (account._clientProfile === 'claude') { result['User-Agent']='claude-cli/2.1.221 (external, cli)'; result['x-app']='cli'; }
  return result;
}

function quotaPerUnitFromResponse(response) {
  const headers = response && response.headers;
  const raw = headers && (headers['x-checkin-quota-per-unit'] || headers['X-Checkin-Quota-Per-Unit']);
  const number = finite(raw);
  return number !== null && number > 0 ? number : null;
}

async function prepareAccount(site, source) {
  if (!source || source.enabled === false) throw new Error('该账号已停用');
  if (source.credentialSaved !== true) throw new Error('请先在账号设置中授权签到。');
  const credentials = credentialParts(await loadCredential(vaultId(site, source)));
  return { ...source, _credential:credentials.accessToken, _refreshToken:credentials.refreshToken, _deferRefreshPersist:true };
}

function vaultId(site, account) {
  return account.vaultRef || `${site.id}.${account.id}`;
}

function modelUrl(site) {
  return site.modelsBase.endsWith('/v1') ? `${site.modelsBase}/models` : site.modelsBase;
}

async function modelCredential(site, source) {
  if (source.useLoginTokenForModels) {
    if (source.authType === 'cookie') throw new Error('Cookie 登录态不能作为模型 Bearer Token');
    if (!source.credentialSaved) throw new Error('请先保存网页登录 Bearer 令牌');
    const credentials = credentialParts(await loadCredential(vaultId(site, source)));
    if (!credentials.accessToken || !/^[\x21-\x7e]+$/.test(credentials.accessToken)) throw new Error('网页登录令牌格式无效，不能用于模型调用');
    return credentials.accessToken;
  }
  if (!source.modelKeySaved) throw new Error('请在账号设置中填写独立的模型 API Key，或启用网页登录令牌用于模型调用');
  return loadCredential(vaultId(site, source) + '.models');
}

async function modelAccount(site, source) {
  if (!source.enabled || !site.enabled) throw new Error('站点或账号已停用');
  return { ...source, userId: '', authType: 'bearer', _forceBearer:source.useLoginTokenForModels === true,
    _credential: await modelCredential(site, source) };
}

async function loadKeyCredential(site, keyInfo) {
  if (keyInfo.credentialType !== 'login-token') return loadCredential(keyInfo.secretRef);
  const accountId = keyInfo.legacyAccountId || keyInfo.ownerAccountId || keyInfo.accountId;
  const account = site.accounts.find(item => item.id === accountId);
  if (!account || !account.useLoginTokenForModels) throw new Error('网页登录令牌模型授权已关闭');
  return modelCredential(site, account);
}

async function configuredQuota(site, account, signal) {
  if (site.family === 'sub2api') return 1;
  const response = await requestJson(site, account, '/api/status', { method: 'GET', signal, timeout: 8 });
  const value = finite(response.json?.data?.quota_per_unit ?? response.json?.quota_per_unit);
  return value && value > 0 ? value : 500000;
}

function applyProfile(target, result) {
  target.userId = result.userId || target.userId;
  if (result.balance !== null) {
    target.lastBalance = result.balance;
    target.balanceUpdatedAt = Date.now();
  }
  if (result.checkin === true) target.checkedDate = today();
  else if (result.checkin === false) target.checkedDate = '';
  target.lastError = result.info?.satisfied ? '' : result.info?.problem || '';
}

async function refreshOne(site, source) {
  return locked('site:'+site.id,()=>locked(`${site.id}:${source.id}`,async()=>{
    const latest = await readState();
    const currentSite = findSite(latest, site.id);
    const current = findAccount(latest, site.id, source.id);
    if (!currentSite.enabled || !current.enabled || currentSite.baseUrl !== site.baseUrl || current.vaultRef !== source.vaultRef) {
      throw new Error('站点或账号已更改，请刷新');
    }
    const account = await prepareAccount(currentSite, current);
    const unit = await configuredQuota(currentSite, account);
    const result = await readStatus(currentSite, account);
    result.quotaPerUnit = result.directBalance ? 1 : result.quotaPerUnit || unit;
    if (result.balance !== null) result.balance /= result.quotaPerUnit;
    await withState(state => {
      const target = findAccount(state, currentSite.id, current.id);
      if (target.vaultRef !== current.vaultRef) throw new Error('账号已在刷新期间变更，已丢弃本次结果');
      applyProfile(target, result);
    });
    const { info, ...summary } = result;
    if (info?.problem) summary.message = `已读取账号资料。${info.problem}`;
    return redact(summary);
  }));
}

async function performCheckin(site, source, options = {}, signal = checkinController.signal) {
  const lockKey = `${site.id}:${source.id}`;
  if (signal.aborted) throw new Error('签到任务已停止');
  const reservation=await locked('site:'+site.id,()=>{
    if (startedCheckins.has(lockKey)) throw new Error('该账号已有签到任务在进行中，请等它结束后再试');
    const task=locked(lockKey,()=>runCheckin(site,source,options,signal));
    startedCheckins.set(lockKey,task);
    return {task};
  });
  try{return await reservation.task;}finally{startedCheckins.delete(lockKey);}
}

async function runCheckin(site, source, options, signal) {
  if (signal.aborted) throw new Error('签到任务已停止');
  if (!site.enabled) throw new Error('该站点已停用');
  const initial = await readState();
  const current = findAccount(initial, site.id, source.id);
  if (options.skipDone !== false && current.checkedDate === today()) {
    return { site: site.name, account: current.name, status: 'already', reward: 0, message: '今日已签到，已跳过' };
  }
  if (findSite(initial, site.id).baseUrl !== site.baseUrl || current.vaultRef !== source.vaultRef) throw new Error('站点或账号已更改，请刷新');
  const account = await prepareAccount(site, current);
  const beforeUnit = await configuredQuota(site, account, signal);
  const before = await readStatus(site, account, signal);
  if (before.balance !== null && !before.directBalance) before.balance /= before.quotaPerUnit || beforeUnit;
  if (signal.aborted) throw new Error('签到任务已停止');
  if (before.userId) account.userId = before.userId;
  const protocol = before.info?.protocol;
  const isSub = site.family === 'sub2api';
  const manual = site.checkinPath && !site.checkinStatusPath && options.skipDone === false && options.accountId === current.id;
  const stop = async (status, message) => {
    await withState(state => {
      const target = findAccount(state, site.id, source.id);
      applyProfile(target, before);
      target.lastError = status === 'already' ? '' : message;
      if (status === 'already' && (!before.info?.topUp || before.info?.topUpClaimed)) target.checkedDate = today();
    });
    return { site:site.name, account:current.name, status, message, reward:0, balance:before.balance };
  };
  if (before.info?.satisfied) return stop('already',before.info.problem||'站点当前余额已满足每日领取目标。');
  if (before.checkin === true && !protocol?.topUp) return stop('already', '站点确认今日已签到，余额已刷新。');
  if (before.info?.problem) return stop(before.info.unknown ? 'unknown' : 'error', before.info.problem);
  if ((!site.checkinPath && !protocol?.post && (isSub || site.family === 'custom')) || (!manual && before.checkin === null)) {
    return stop('unknown', site.checkinPath ? '未能确认今日签到状态，已跳过。核实后可手动确认重试。' : '请填写匹配的签到状态和提交路径，或在站点网页签到。');
  }
  const endpoint = site.checkinPath || protocol?.post || (site.family === 'veloera' ? '/api/user/check_in' : '/api/user/checkin');
  const method = site.checkinPath ? site.checkinMethod : 'POST';
  const body = site.checkinBody ?? (protocol?.json && method === 'POST' && !site.checkinPath ? {} : undefined);
  const retries = Number.isInteger(options.retry) ? Math.max(0, Math.min(2, options.retry)) : 1;
  let response = await requestJson(site, account, endpoint, { method, body, signal });
  for (let attempt = 0; response.status === 429 && attempt < retries; attempt++) {
    await delay(800 * (attempt + 1));
    if (signal.aborted) throw new Error('签到任务已停止');
    response = await requestJson(site, account, endpoint, { method, body, signal });
  }
  let interpreted = interpretCheckin(response);
  const ambiguous = response.status === 0 || response.status >= 500 || interpreted.status === 'unknown';
  const duplicate = response.status === 409 || /^(?:DAILY_)?CHECKIN_ALREADY_(?:DONE|COMPLETED|CLAIMED)$/.test(response.json?.reason || '');
  if (interpreted.status === 'error' && !ambiguous && !duplicate) {
    return stop('error', panelFailure(response,'签到请求失败'));
  }
  let after = null;
  const singleStatusProtocol = protocol?.xingchi === true || protocol?.jarvis === true;
  if (!signal.aborted && (protocol || interpreted.status === 'success')) {
    if (singleStatusProtocol) {
      after = await tryReadCheckinStatus(site, { ...account, userId:current.userId }, signal, protocol, true);
    } else {
      try { after = await readStatus(site, account, signal, protocol); }
      catch { /* A lost response must not trigger a second claim. */ }
    }
  }
  if (singleStatusProtocol) {
    if (!after || after.checked !== true) return stop('unknown', '请求已发出，站点尚未确认今日已签。请先刷新状态，未重复提交。');
    if (ambiguous || duplicate || interpreted.status !== 'success') interpreted = {status:'already',reward:0,message:'回读确认今日已签到，未重复记账'};
  } else if (ambiguous || duplicate || (isSub && protocol && after?.checkin !== true)) {
    if (after?.checkin !== true) return stop('unknown', '请求已发出，站点尚未确认今日已签。请先刷新状态，未重复提交。');
    interpreted = {status:'already',reward:0,message:'回读确认今日已签到，未重复记账'};
  }
  if (signal.aborted) throw new Error('签到任务已停止');
  let balance = before.balance;
  const divisor = interpreted.unit === 'quota' ? before.quotaPerUnit || beforeUnit : 1;
  let reward = protocol?.topUp ? null : interpreted.reward == null ? null : interpreted.reward / divisor;
  if (after && after.balance !== null) {
    balance = after.directBalance ? after.balance : after.balance / (after.quotaPerUnit || beforeUnit);
    if (!isSub && reward === null && before.balance !== null && balance - before.balance > 0.000001) reward = balance - before.balance;
  }
  const result = {
    site: site.name,
    siteId: site.id,
    account: current.name,
    accountId: current.id,
    status: interpreted.status,
    reward: interpreted.status === 'already' ? 0 : reward,
    balance,
    message: protocol?.topUp && interpreted.status==='success' ? '每日额度已领取，账户余额已刷新。' : interpreted.message
  };
  await withState(state => {
    const target = findAccount(state, site.id, source.id);
    applyProfile(target, { userId:before.userId, balance, checkin:true });
    if (!protocol?.topUp && reward > 0 && !state.ledger.some(item => item.date === today() && item.siteId === site.id && item.accountId === source.id)) {
      target.totalIncome += reward;
      state.ledger.unshift({ id: randomId(), date: today(), at: Date.now(), siteId: site.id, site: site.name, accountId: source.id, account: current.name, reward, currency: 'USD', source: 'checkin' });
      state.ledger.length = Math.min(state.ledger.length, LEDGER_LIMIT);
    }
  });
  return result;
}

function interpretCheckin(response) {
  const root = response.json;
  const data = isRecord(root?.data) ? root.data : root;
  const message = String(root?.message || root?.msg || root?.reason || data?.message || data?.msg || '').slice(0, 300);
  const quotaSource = data?.quota_awarded ?? root?.quota_awarded;
  const moneySource = data?.reward ?? data?.amount ?? data?.reward_amount;
  const rewardSource = quotaSource ?? moneySource ?? (/(签到成功|check.?in.*success|successfully)/i.test(message) ? data?.quota : null);
  const hasReward = finite(rewardSource) !== null;
  const reason = String(root?.reason ?? root?.code ?? data?.reason ?? data?.code ?? '');
  const duplicateText = `${reason} ${message}`;
  const negated = /\b(?:not|never|no longer|not yet)\s+(?:been\s+)?(?:done|completed|claimed|signed|checked in)\b|尚未签到|未签到/i.test(duplicateText);
  const duplicateTextMatch = /\b(?:already\s+(?:checked in|signed|claimed)|daily[_ -]?checkin[_ -]?(?:done|complete|claimed)|check[_ -]?in[_ -]?(?:already[_ -]?)?(?:done|complete(?:d)?|claimed|signed))\b|已签|已领|重复签到|今日已签到/i.test(duplicateText);
  const already = response.status === 409 || data?.already === true || data?.new_reward === false ||
    (data?.claimed === true && !hasReward) || (!negated && duplicateTextMatch);
  if (already) return { status:'already', reward:0, message:'站点确认今日已签到' };
  if (!response.ok) return { status:'error', message:panelFailure(response, '签到请求失败') };
  if (!isRecord(root)) return { status:'unknown', message:'签到接口未返回可识别的 JSON 确认' };
  if ([root, data].some(value => value?.error || value?.success === false || (value?.code !== undefined && value.code !== 0 && value.code !== '0'))) {
    return { status:'error', message:panelFailure(response,'站点返回签到失败') };
  }
  const explicit = root.success === true || root.code === 0 || root.code === '0' || data?.success === true || data?.code === 0 || data?.checked_in === true || Boolean(isRecord(data.status) && data.status.claimed_today) || hasReward || /签到成功|check.?in.*success|successfully/i.test(message);
  if (!explicit) return { status:'unknown', message:'响应中未找到明确的签到成功标记，未自动重试' };
  const reward = finite(rewardSource ?? (isRecord(data.status) ? data.status.quota_awarded : null));
  return { status:'success', unit:quotaSource != null || (moneySource == null && data?.quota != null) ? 'quota' : 'currency',
    reward:reward !== null && reward >= 0 ? reward : null, message:'站点已确认签到成功' };
}

async function setAccountError(siteId, accountId, message) {
  await withState(state => {
    findAccount(state, siteId, accountId).lastError = String(message).slice(0, 300);
  });
}

function findSite(state, siteId) {
  const site = state.sites.find(item => item.id === String(siteId || ''));
  if (!site) throw new Error('找不到指定站点');
  return site;
}

function findAccount(state, siteId, accountId) {
  const site = findSite(state, siteId);
  const account = site.accounts.find(item => item.id === String(accountId || ''));
  if (!account) throw new Error('找不到指定账号');
  return account;
}

function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (!isRecord(value)) return value;
  const result = {};
  for (const [key, child] of Object.entries(value)) {
    if (/^(?:token|secret|password|cookie|credential|credentials|authorization|session|accessToken|refreshToken|access_token|refresh_token)$/i.test(key)) continue;
    result[key] = redact(child);
  }
  return result;
}

function uiPublicState(state) {
  const result = publicState(state);
  result.sites.forEach((site, index) => { site.checkinBody = state.sites[index].checkinBody; });
  result.checkinProgress = checkinProgress ? {...checkinProgress} : null;
  result.diagnostics = {pluginVersion:PLUGIN_VERSION, buildTime:BUILD_TIME, sourceHash:SOURCE_HASH};
  return result;
}

function gatewayStatus() {
  return relay?.status() || {running:false, baseUrl:'', requests:0, failed:0, active:0, lastMs:null,
    modelCount:0, lastModelMs:null, averageMs:null, recent:[],
    usage:{reported:0, totalTokens:null, inputTokens:null, outputTokens:null}};
}

function routedKeyAccount(site, key) {
  const accountId = key.ownerAccountId || key.legacyAccountId;
  return accountId ? site.accounts.find(account => account.id === accountId && account.enabled) : null;
}

function routableModels(site, key) {
  const account = routedKeyAccount(site, key);
  return key.models.length ? key.models : account?.models || [];
}

function routeBase(site) {
  const base = site.modelsBase.endsWith('/models') ? site.modelsBase.slice(0, -7) : site.modelsBase;
  return base.startsWith('https://') && base.endsWith('/v1') ? base : '';
}

function routeEligible(site, key, now = Date.now()) {
  return site.enabled && !!routeBase(site) && key.enabled && key.routed && !key.invalid && !key.missingSecret &&
    key.cooldownUntil <= now && (!key.ownerAccountId && !key.legacyAccountId || !!routedKeyAccount(site,key)) && routableModels(site,key).length > 0;
}

function configuredRoutes(state, now = Date.now(), respectDefault = true) {
  const sites = respectDefault && state.settings.defaultSiteId ? state.sites.filter(site => site.id === state.settings.defaultSiteId) : state.sites;
  return sites.flatMap(site => site.modelKeys.filter(key => routeEligible(site,key,now)).map(key => ({
    site, key, siteId:site.id, siteName:site.name, models:routableModels(site,key)
  })));
}

function resolvedRoutes(state, now = Date.now(), respectDefault = true) {
  return namespaceModelRoutes(configuredRoutes(state,now,respectDefault)).filter(route=>route.models.length>0);
}

function keyPoolSummary(state) {
  const now = Date.now();
  const day = today();
  const sites = state.sites;
  const keys = sites.flatMap(site => (site.modelKeys || []).map(key => ({ ...key, siteId: site.id, siteName: site.name, siteEnabled:site.enabled, site, models:routableModels(site,key) })));
  const routable = resolvedRoutes(state,now,false);
  const activeRoutes = resolvedRoutes(state,now);
  const routesByKey = new Map(routable.map(route=>[`${route.siteId}:${route.key.id}`,route]));
  const invalid = keys.filter(key => key.invalid);
  const bySite = keys.map(key => {
    const route=routesByKey.get(`${key.siteId}:${key.id}`);
    const accountId=key.ownerAccountId||key.legacyAccountId;
    const ownerUnavailable=accountId&&!key.site.accounts.some(account=>account.id===accountId&&account.enabled);
    const status=key.missingSecret?'missing-secret':key.invalid?'invalid':!key.siteEnabled||ownerUnavailable||!key.enabled||!key.routed?'disabled':key.cooldownUntil>now?'cooling':route?'configured':'disabled';
    return { siteId:key.siteId,siteName:key.siteName,label:key.label,keyId:key.id,status,
      models:route?.models||[],modelCount:route?.models.length||0,lastLatencyMs:key.stats?.lastLatencyMs,lastErrorType:key.stats?.lastErrorType||'' };
  });
  const scopedSiteIds=new Set(state.settings.defaultSiteId?[state.settings.defaultSiteId]:sites.map(site=>site.id));
  const cooling=bySite.filter(key=>key.status==='cooling'&&scopedSiteIds.has(key.siteId));
  const invalidCount=bySite.filter(key=>key.status==='invalid'&&scopedSiteIds.has(key.siteId)).length;
  const todayStats = sites.filter(site=>scopedSiteIds.has(site.id)).reduce((sum,site) => {
    const bucket = site.modelKeyHealth?.daily?.[day] || {};
    return { success: sum.success + (bucket.success||0), failed: sum.failed + (bucket.failed||0), requests: sum.requests + (bucket.requests||0),
      reportedUsage:sum.reportedUsage+(bucket.reportedUsage||0), totalTokens: sum.totalTokens + (bucket.totalTokens||0), inputTokens:sum.inputTokens+(bucket.inputTokens||0), outputTokens:sum.outputTokens+(bucket.outputTokens||0) };
  }, { success: 0, failed: 0, requests: 0, reportedUsage:0, totalTokens: 0, inputTokens:0, outputTokens:0 });
  return { active: activeRoutes.length, cooling: cooling.length, invalid: invalidCount, total: keys.filter(key=>scopedSiteIds.has(key.siteId)).length, bySite, todayStats };
}

function applyKeyResult(state, route, result, now = Date.now(), day = today()) {
  if (!route?.siteId || !route?.keyId || !route?.secretRef || result?.classification?.kind === 'aborted') return false;
  const site = state.sites.find(site => site.id === route.siteId);
  if (!site) return false;
  const key = site.modelKeys.find(key => key.id === route.keyId);
  if (!key || key.secretRef !== route.secretRef) return false;
  const classification = result.classification || { kind: result.ok ? 'ok' : 'nonretryable', invalid: false };
  if (result.ok) {
    key.stats.success = (key.stats.success || 0) + 1;
    key.stats.lastLatencyMs = Number.isFinite(result.latencyMs) ? result.latencyMs : key.stats.lastLatencyMs;
    key.stats.lastUsedAt = now;
    if (result.usage) {
      const inc = (field, value) => { if (Number.isFinite(value)) key.stats[field] = (key.stats[field] || 0) + value; };
      inc('inputTokens', result.usage.inputTokens);
      inc('outputTokens', result.usage.outputTokens);
      inc('totalTokens', result.usage.totalTokens);
    }
    if (key.failureCount > 0) { key.failureCount = 0; key.cooldownUntil = 0; }
  } else {
    key.stats.failed = (key.stats.failed || 0) + 1;
    key.stats.lastErrorType = classification.kind;
    key.stats.lastUsedAt = now;
    if (classification.invalid) { key.invalid = true; key.disabledReason = 'upstream 401'; key.cooldownUntil = 0; key.failureCount = (key.failureCount || 0) + 1; }
    else if (classification.cooldownUntil) { key.cooldownUntil = classification.cooldownUntil; key.failureCount = (key.failureCount || 0) + 1; }
  }
  site.modelKeyHealth = { daily: site.modelKeyHealth?.daily || {} };
  const bucket = site.modelKeyHealth.daily[day] || { success: 0, failed: 0, requests: 0, reportedUsage:0, inputTokens:0, outputTokens:0, totalTokens: 0 };
  bucket.requests = (bucket.requests || 0) + 1;
  if (result.ok) bucket.success = (bucket.success || 0) + 1; else bucket.failed = (bucket.failed || 0) + 1;
  if(result.ok&&result.usage){
    for(const field of ['inputTokens','outputTokens','totalTokens'])if(Number.isSafeInteger(result.usage[field])&&result.usage[field]>=0)bucket[field]=(bucket[field]||0)+result.usage[field];
    if(['inputTokens','outputTokens','totalTokens'].some(field=>Number.isSafeInteger(result.usage[field])&&result.usage[field]>=0))bucket.reportedUsage=(bucket.reportedUsage||0)+1;
  }
  site.modelKeyHealth.daily[day] = bucket;
  return true;
}

function publicState(state) {
  const sites = state.sites.map(site => ({
    id: site.id, name: site.name, baseUrl: site.baseUrl, family: site.family, enabled: site.enabled,
    loginUrl: site.loginUrl, profilePath: site.profilePath, checkinStatusPath: site.checkinStatusPath,
    checkinPath: site.checkinPath, checkinMethod: site.checkinMethod, modelsBase: site.modelsBase,
    upstreamProtocol:site.upstreamProtocol, clientProfile:site.clientProfile, allowCrossProviderFallback:site.allowCrossProviderFallback,
    retryServerErrors:site.retryServerErrors, keyStrategy:site.keyStrategy, contextPolicy:site.contextPolicy, turnGuard:site.turnGuard,
    modelKeyHealth:site.modelKeyHealth, modelKeys:site.modelKeys.map(({secretRef,...key})=>({...key})),
    accounts: site.accounts.map(account => ({
      id: account.id, name: account.name, userId: account.userId, authType: account.authType,
      credentialSaved: account.credentialSaved, modelKeySaved: account.modelKeySaved, useLoginTokenForModels:account.useLoginTokenForModels, modelKeyId:account.modelKeyId, routed: account.routed,
      latencyMs: account.generationLatencyMs ?? account.latencyMs, catalogLatencyMs: account.catalogLatencyMs,
      generationLatencyMs: account.generationLatencyMs, enabled: account.enabled, checkedDate: account.checkedDate,
      lastBalance: account.lastBalance, totalIncome: account.totalIncome, balanceUpdatedAt: account.balanceUpdatedAt,
      lastError: account.lastError, models: account.models
    }))
  }));
  return {
    version: state.version, sites, ledger: state.ledger,
    gateway: gatewayStatus(), today: today(), keyPool: keyPoolSummary(state),
    settings: state.settings, updatedAt: state.updatedAt,
    diagnostics: {pluginVersion:PLUGIN_VERSION, buildTime:BUILD_TIME, sourceHash:SOURCE_HASH},
    totals: {
      sites: sites.length,
      accounts: sites.reduce((sum, site) => sum + site.accounts.length, 0),
      checked: sites.reduce((sum, site) => sum + site.accounts.filter(account => account.checkedDate === today()).length, 0),
      balance: sites.flatMap(site => site.accounts).reduce((sum, account) => sum + (account.lastBalance || 0), 0),
      rewardsToday: state.ledger.filter(item => item.date === today()).reduce((sum, item) => sum + (Number(item.reward) || 0), 0)
    }
  };
}

async function runCheckins(options = {}) {
  if (checkinProgress) throw new Error('已有签到任务正在进行中，请先等待完成或停止');
  if (checkinController.signal.aborted) checkinController = new AbortController();
  const signal = checkinController.signal;
  const initial = await readState();
  if (signal.aborted) return {results:[], summary:summarize([]), stopped:true};
  const siteFilter = options.siteId ? String(options.siteId) : null;
  const accountFilter = options.accountId ? String(options.accountId) : null;
  if (accountFilter && !siteFilter) throw new Error('指定账号时必须同时指定 siteId，避免跨站误操作');
  if (siteFilter && !initial.sites.some(site => site.id === siteFilter)) throw new Error('找不到指定站点');
  if (accountFilter && !initial.sites.some(site => site.id === siteFilter && site.accounts.some(account => account.id === accountFilter))) throw new Error('找不到指定账号');
  const sites = initial.sites.filter(site => site.enabled && (!siteFilter || site.id === siteFilter));
  const candidates = sites.flatMap(site => site.accounts.filter(account => account.enabled && (account.credentialSaved || accountFilter) && (!accountFilter || account.id === accountFilter)).map(account => ({site,account})));
  const results = [];
  checkinProgress = { total:candidates.length, completed:0, currentSite:'', currentAccount:'', results:0, stopped:false };
  try {
    for (const {site, account} of candidates) {
      if (signal.aborted) { checkinProgress.stopped = true; break; }
      checkinProgress.currentSite = site.name;
      checkinProgress.currentAccount = account.name;
      try { results.push(await performCheckin(site, account, options, signal)); }
      catch (error) {
        if (signal.aborted) { checkinProgress.stopped = true; break; }
        const message = safeError(error);
        await setAccountError(site.id, account.id, message).catch(() => {});
        results.push({ site: site.name, account: account.name, status: 'error', reward: 0, message });
      }
      checkinProgress.completed += 1;
      checkinProgress.results = results.length;
    }
  } finally {
    if (signal.aborted && checkinProgress) checkinProgress.stopped = true;
  }
  let stopped = false;
  let progress = null;
  try {
    const state = await readState();
    if (options.notify && state.settings.notification && results.length) {
      const summary = results.map(result => `${result.site}/${result.account}: ${result.message}`).join('\n').slice(0, 900);
      await hostCall('host.notify', { title: '签到网关', body: summary, key: 'checkin-gateway.daily' }).catch(() => {});
    }
  } finally {
    stopped = checkinProgress?.stopped === true;
    progress = checkinProgress ? {...checkinProgress} : null;
    checkinProgress = null;
  }
  return { results, summary: summarize(results), stopped, progress };
}

function summarize(results) {
  return {
    total: results.length,
    success: results.filter(result => result.status === 'success').length,
    already: results.filter(result => result.status === 'already').length,
    failed: results.filter(result => result.status === 'error' || result.status === 'unknown').length,
    reward: results.reduce((sum, result) => sum + (Number(result.reward) || 0), 0)
  };
}

async function refreshAccounts(options = {}) {
  const state = await readState();
  if (options.accountId && !options.siteId) throw new Error('指定账号时必须同时指定 siteId，避免跨站误操作');
  if (options.siteId && !state.sites.some(site => site.id === options.siteId)) throw new Error('找不到指定站点');
  const output = [];
  for (const site of state.sites.filter(site => site.enabled && (!options.siteId || site.id === options.siteId))) {
    for (const account of site.accounts.filter(account => account.enabled && account.credentialSaved && (!options.accountId || account.id === options.accountId))) {
      try { output.push({ site: site.name, account: account.name, status: 'ok', ...(await refreshOne(site, account)) }); }
      catch (error) {
        const message = safeError(error);
        await setAccountError(site.id, account.id, message).catch(() => {});
        output.push({ site: site.name, account: account.name, status: 'error', message });
      }
    }
  }
  return { results: output, summary: { total: output.length, succeeded: output.filter(item => item.status === 'ok').length, failed: output.filter(item => item.status === 'error').length } };
}

async function fetchModels(options = {}) {
  const state = await readState();
  if ((options.accountId || options.keyId) && !options.siteId) throw new Error('指定账号或模型 Key 时必须同时指定 siteId，避免跨站误操作');
  if (options.siteId && !state.sites.some(site => site.id === options.siteId)) throw new Error('找不到指定站点');
  const output = [];
  for (const site of state.sites.filter(site => site.enabled && (!options.siteId || site.id === options.siteId))) {
    const selectedKeys = site.modelKeys.filter(key => key.enabled && !key.invalid && !key.missingSecret &&
      (!options.accountId || key.ownerAccountId === options.accountId || key.legacyAccountId === options.accountId) &&
      (!options.keyId || key.id === options.keyId));
    for (const keyInfo of selectedKeys) {
      try {
        const account = {_credential:await loadKeyCredential(site,keyInfo),authType:'bearer',_forceBearer:keyInfo.credentialType==='login-token',_protocol:keyInfo.protocol,_clientProfile:keyInfo.clientProfile};
        const start = Date.now();
        const response = await requestJson(site, account, keyInfo.protocol==='anthropic'?`${site.modelsBase}/models`:modelUrl(site), { method: 'GET' });
        if (!response.ok || !isRecord(response.json) && !Array.isArray(response.json)) throw apiError(response, '模型列表请求失败');
        const data = response.json.data ?? response.json.models ?? response.json;
        if (!Array.isArray(data) || response.json.success === false) throw new Error('未返回有效模型列表，请检查模型密钥及接口地址');
        const names = [...new Set(data.map(item => typeof item === 'string' ? item : item?.id || item?.name)
          .filter(name => typeof name === 'string' && name.trim() && name.length <= 200))].slice(0, 100);
        const latencyMs = Date.now() - start;
        await withState(next => {
          const target = next.sites.find(item=>item.id===site.id)?.modelKeys.find(item=>item.id===keyInfo.id);
          if (!target || target.secretRef !== keyInfo.secretRef) throw new Error('模型 Key 已更改，请重新拉取');
          Object.assign(target, {models:names, stats:{...target.stats,lastLatencyMs:latencyMs}, cooldownUntil:0, invalid:false, missingSecret:false, disabledReason:''});
        });
        output.push({ site: site.name, account: keyInfo.label, keyId:keyInfo.id, status: 'ok', models: names });
      } catch (error) { output.push({ site: site.name, account: keyInfo.label, keyId:keyInfo.id, status: 'error', message: safeError(error) }); }
    }
  }
  await syncProviderOrLog();
  return { results: output, totalModels: output.reduce((sum, item) => sum + (item.models?.length || 0), 0) };
}

async function probeSite(options) {
  const state = await readState();
  const site = findSite(state, options.siteId);
  const selected = options.accountId ? site.accounts.find(account => account.id === options.accountId) : site.accounts.find(account => account.enabled && account.credentialSaved);
  if (!selected) throw new Error('请先配置带登录凭据的账号');
  if (!site.enabled) throw new Error('该站点已停用');
  const account = await prepareAccount(site, selected);
  const started = Date.now();
  const profile = await requestJson(site, account, site.profilePath, {method:'GET'});
  const out = {
    site:site.name, account:selected.name, readOnly:true,
    profile:{ status:profile.status, accessible:false, elapsedMs:Date.now() - started },
    checkin:{ status:0, getSupported:false, skippedMutatingRoute:false },
    models:{ skipped:true, reason:'模型目录读取和生成测试请在模型实验室单独执行' }
  };
  let parsed;
  try { parsed = parseProfile(site, account, profile, out.profile.elapsedMs); }
  catch (error) { return { ...out, message:safeError(error) }; }
  out.profile.accessible = true;
  const info = await tryReadCheckinStatus(site, { ...account, userId:parsed.userId });
  out.checkin = { status:info.status, getSupported:info.checked !== null, checked:info.checked,
    skippedMutatingRoute:info.skippedMutatingRoute === true };
  out.message = info.problem || (info.checked === null ? '账号授权有效，未配置只读状态接口。' : `账号授权有效，${info.checked ? '今日已签' : '今日未签'}。`);
  return out;
}

async function testModel(options = {}) {
  const state = await readState();
  if (!options.siteId || (!options.accountId && !options.keyId)) throw new Error('模型测试必须指定站点以及账号或模型 Key');
  const site = findSite(state, options.siteId);
  const keyInfo = options.keyId ? site.modelKeys.find(key => key.id === String(options.keyId)) : null;
  const source = options.keyId ? null : site.accounts.find(account => account.id === String(options.accountId));
  if (options.keyId && (!keyInfo || keyInfo.missingSecret || !keyInfo.enabled)) throw new Error('找不到可用的模型 Key');
  if (!options.keyId && !source) throw new Error('找不到指定账号');
  const models = keyInfo?.models || source?.models || [];
  const model = typeof options.model === 'string' ? options.model.trim() : '';
  if (!model || model.length > 200 || !models.includes(model)) throw new Error('请选择该来源缓存目录中的模型');
  const base = site.modelsBase.replace(/\/models$/, '');
  const started = Date.now();
  let account, endpoint, body;
  if (keyInfo) {
    account = {_credential:await loadKeyCredential(site,keyInfo),authType:'bearer',_forceBearer:keyInfo.credentialType==='login-token',_protocol:keyInfo.protocol,_clientProfile:keyInfo.clientProfile};
    if (keyInfo.protocol === 'anthropic') {
      endpoint = `${base}/messages`;
      body = chatToAnthropic({model,messages:[{role:'user',content:'Reply with OK.'}],max_tokens:1});
    } else if (keyInfo.protocol === 'responses') {
      endpoint = `${base}/responses`;
      body = {model,input:'Reply with OK.',max_output_tokens:1,stream:false,store:false};
    } else {
      endpoint = `${base}/chat/completions`;
      body = {model,messages:[{role:'user',content:'Reply with OK.'}],max_tokens:1};
    }
  } else {
    account = await modelAccount(site, source);
    endpoint = `${base}/chat/completions`;
    body = {model,messages:[{role:'user',content:'Reply with OK.'}],max_tokens:1};
  }
  const response = await requestJson(site, account, endpoint, {method:'POST',timeout:60,body});
  const valid = response.ok && isRecord(response.json) && !response.json.error &&
    (keyInfo?.protocol === 'anthropic' ? response.json.type === 'message' :
      keyInfo?.protocol === 'responses' ? response.json.object === 'response' || Array.isArray(response.json.output) :
      Array.isArray(response.json.choices));
  if (!valid) throw new Error(response.status ? `模型测试失败（HTTP ${response.status}）` : '模型测试请求失败，请检查站点连接');
  const elapsedMs = Date.now() - started;
  await withState(next => {
    if (keyInfo) {
      const target = findSite(next,site.id).modelKeys.find(key => key.id === keyInfo.id);
      if (!target || target.secretRef !== keyInfo.secretRef) throw new Error('模型 Key 已更改，请重新测试');
      target.stats = {...target.stats,lastLatencyMs:elapsedMs,lastErrorType:''};
      target.invalid = false;
      target.cooldownUntil = 0;
      target.missingSecret = false;
      target.disabledReason = '';
    } else {
      const target = findAccount(next, site.id, source.id);
      target.generationLatencyMs = elapsedMs;
      target.latencyMs = elapsedMs;
    }
  });
  return {site:site.name,account:keyInfo ? `Key · ${keyInfo.label}` : source.name,keyId:keyInfo?.id || '',model,status:'ok',elapsedMs,requests:1};
}

async function locked(key, operation) {
  const previous = siteLocks.get(key) || Promise.resolve();
  let release;
  const current = new Promise(resolve => { release = resolve; });
  const queued = previous.then(() => current, () => current);
  siteLocks.set(key, queued);
  await previous.catch(() => {});
  try { return await operation(); }
  finally {
    release();
    if (siteLocks.get(key) === queued) siteLocks.delete(key);
  }
}

function delay(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}

async function scheduleTick() {
  const state = await readState();
  if (!state.settings.autoCheckin || checkinProgress) return;
  const now = new Date();
  const [hour, minute] = state.settings.dailyTime.split(':').map(Number);
  const failedToday = state.settings.lastRunDate === today() && state.settings.lastRunStatus === 'failed';
  const staleRun = state.settings.lastRunDate === today() && state.settings.lastRunStatus === 'running' && Date.now() - state.settings.lastRunAt >= 10 * 60 * 1000;
  if (now.getHours() * 60 + now.getMinutes() < hour * 60 + minute ||
      (state.settings.lastRunDate === today() && state.settings.lastRunStatus !== 'failed' && !staleRun) ||
      (failedToday && Date.now() - state.settings.lastRunAt < 10 * 60 * 1000)) return;
  const reservation = await locked('__state__', async () => {
    const latest = await readState();
    const failedToday = latest.settings.lastRunDate === today() && latest.settings.lastRunStatus === 'failed';
    const staleRun = latest.settings.lastRunDate === today() && latest.settings.lastRunStatus === 'running' && Date.now() - latest.settings.lastRunAt >= 10 * 60 * 1000;
    if (!latest.settings.autoCheckin || checkinProgress ||
        (latest.settings.lastRunDate === today() && latest.settings.lastRunStatus !== 'failed' && !staleRun) ||
        (failedToday && Date.now() - latest.settings.lastRunAt < 10 * 60 * 1000)) return false;
    latest.settings.lastRunDate = today();
    latest.settings.lastRunAt = Date.now();
    latest.settings.lastRunStatus = 'running';
    await writeState(latest);
    return true;
  });
  if (!reservation) return;
  try {
    const result = await runCheckins({ skipDone: true, retry: 1, notify: true });
    await withState(latest => {
      latest.settings.lastRunStatus = result.stopped || result.summary.failed ? 'failed' : 'success';
    });
  } catch (error) {
    await withState(latest => { latest.settings.lastRunStatus = 'failed'; });
    throw error;
  }
}

function startScheduler() {
  if (scheduleTimer) return;
  scheduleTimer = setInterval(() => scheduleTick().catch(error => process.stderr.write(`[checkin-gateway] scheduler: ${safeError(error)}\n`)), 30_000);
  scheduleTimer.unref();
  scheduleTick().catch(error => process.stderr.write(`[checkin-gateway] scheduler: ${safeError(error)}\n`));
}

async function saveModelKey(params) {
  const siteId=text(params.siteId,'站点',80);
  return locked('site:'+siteId,async()=>saveModelKeyUnlocked(params,siteId));
}

async function saveModelKeyUnlocked(params,siteId) {
  const input=params.modelKey;
  if(!isRecord(input))throw new Error('模型 Key 配置无效');
  const id=typeof input.id==='string'&&input.id?input.id:randomId();
  const raw=typeof params.apiKey==='string'?params.apiKey.trim():'';
  const snapshot=findSite(await readState(),siteId);
  const existing=snapshot.modelKeys.find(item=>item.id===id);
  if(!raw&&!existing)throw new Error('请填写模型 API Key');
  if(raw)validateCredential(raw);
  if(existing?.legacy)throw new Error('旧账号模型 Key 请在账号设置中更新，避免中断旧配置');
  const nextSecretRef=raw?`m${randomId()}`:existing?.secretRef;
  let staged=false;
  try{
    if(raw){await saveCredential(nextSecretRef,raw);staged=true;}
    const result=await withState(state=>{
      const site=findSite(state,siteId);
      if(site.modelKeys.some(item=>item.id!==id&&item.label===input.label&&input.label))throw new Error('该站点已存在同名模型 Key');
      const key=keyPool.normalizeSiteKeys({...site,modelKeys:site.modelKeys.filter(item=>item.id!==id).concat([{...existing,...input,id,secretRef:nextSecretRef,legacy:false,routed:true,enabled:input.enabled!==false,models:Array.isArray(input.models)?input.models:existing?.models||[],...(raw?{invalid:false,missingSecret:false,disabledReason:'',cooldownUntil:0,failureCount:0,lastFailureAt:0,lastFailureStatus:0,stats:{...(existing?.stats||{}),lastErrorType:''}}:{})}])},site.accounts).find(item=>item.id===id);
      if(!key)throw new Error('模型 Key 无法保存');
      site.modelKeys=site.modelKeys.filter(item=>item.id!==id).concat([key]);
      return uiPublicState(state);
    });
    if(staged&&existing?.secretRef)await deleteUnreferencedCredential(existing.secretRef).catch(error=>hostCall('host.log',{level:'warn',tag:'checkin-gateway',message:`旧模型 Key 密钥清理失败：${safeError(error)}`} ).catch(()=>{}));
    await syncProviderOrLog();
    return result;
  }catch(error){if(staged)await deleteCredential(nextSecretRef).catch(()=>{});throw error;}
}

async function deleteModelKey(params) {
  const siteId=text(params.siteId,'站点',80), id=text(params.keyId,'Key',80);
  return locked('site:'+siteId,async()=>{
  const removed=await withState(state=>{
    const site=findSite(state,siteId), key=site.modelKeys.find(item=>item.id===id);
    if(!key)throw new Error('找不到模型 Key');
    if(key.legacy)throw new Error('旧账号模型 Key 应在账号设置中清理');
    site.modelKeys=site.modelKeys.filter(item=>item.id!==id);
    return {public:uiPublicState(state),secretRef:key.secretRef};
  });
  if(removed.secretRef)await deleteUnreferencedCredential(removed.secretRef).catch(error=>hostCall('host.log',{level:'warn',tag:'checkin-gateway',message:`模型 Key 密钥清理失败：${safeError(error)}`} ).catch(()=>{}));
  await syncProviderOrLog();
  return removed.public;
  });
}

async function updateSiteOptions(params) {
  const siteId = text(params.siteId, '站点', 80);
  const options = params.options;
  if (!isRecord(options)) throw new Error('站点选项无效');
  return locked('site:'+siteId,()=>withState(state => {
    const site = findSite(state, siteId);
    const patch = {};
    for (const key of ['upstreamProtocol','clientProfile','allowCrossProviderFallback','retryServerErrors','keyStrategy','contextPolicy','turnGuard']) {
      if (options[key] !== undefined) patch[key] = options[key];
    }
    Object.assign(site, patch);
    site.upstreamProtocol = ['auto','openai','responses','anthropic'].includes(site.upstreamProtocol) ? site.upstreamProtocol || 'auto' : 'auto';
    site.clientProfile = ['native','codex','claude'].includes(site.clientProfile) ? site.clientProfile || 'native' : 'native';
    site.allowCrossProviderFallback = site.allowCrossProviderFallback === true;
    site.retryServerErrors = site.retryServerErrors === true;
    site.keyStrategy = ['order','round','priority','weighted','latency'].includes(site.keyStrategy) ? site.keyStrategy || 'priority' : 'priority';
    site.contextPolicy = normalizeContextPolicy(site.contextPolicy);
    site.turnGuard = normalizeTurnGuard(site.turnGuard);
    site.modelKeys = keyPool.normalizeSiteKeys(site, site.accounts).filter(key=>key.legacyAccountId?site.accounts.some(account=>account.id===key.legacyAccountId&&(account.modelKeySaved||account.useLoginTokenForModels&&account.credentialSaved)):true);
    return uiPublicState(state);
  }));
}

async function saveSite(params) {
  const input = params.site;
  if (!isRecord(input)) throw new Error('站点配置无效');
  const siteId = input.id || randomId();
  return locked('site:'+siteId,async()=>{
  const result = await withState(state => {
    const existing = state.sites.find(item => item.id === siteId);
    const merged = normalizeSite({ ...existing, ...input, accounts:existing?.accounts || [], id: siteId, createdAt: existing?.createdAt || Date.now() });
    if (existing && (existing.accounts.length || existing.modelKeys.length) && existing.baseUrl !== merged.baseUrl) throw new Error('已有账号或模型 Key 的站点不能更换基址，请另建站点');
    if (existing && merged.modelsBase !== existing.modelsBase) {
      for (const account of merged.accounts) Object.assign(account, { models: [], catalogLatencyMs: null, generationLatencyMs: null, latencyMs: null, routed: false });
    }
    const duplicate = state.sites.find(item => item.id !== siteId && item.baseUrl === merged.baseUrl);
    if (duplicate) throw new Error(`该网址已存在于站点「${duplicate.name}」`);
    if (existing) state.sites[state.sites.indexOf(existing)] = merged;
    else state.sites.push(merged);
    return { siteId, state: uiPublicState(state) };
  });
  await syncProviderOrLog();
  return result;
  });
}

async function removeSite(params) {
  const siteId = text(params.siteId, '站点', 80);
  return locked('site:'+siteId,async()=>{
  if ([...startedCheckins.keys()].some(key => key.startsWith(`${siteId}:`))) throw new Error('该站点有签到任务正在进行，请完成后再删除');
  const removed = await withState(state => {
    const site = findSite(state, siteId);
    const accounts = site.accounts.slice();
    state.sites = state.sites.filter(item => item.id !== site.id);
    state.ledger = state.ledger.filter(entry => entry.siteId !== site.id);
    if (state.settings.defaultSiteId === site.id) state.settings.defaultSiteId = '';
    return {public:uiPublicState(state), site, accounts};
  });
  const refs=new Set(removed.accounts.flatMap(account=>[account.credentialSaved?vaultId(removed.site,account):'',account.modelKeySaved?vaultId(removed.site,account)+'.models':'']).filter(Boolean));
  for(const key of removed.site.modelKeys||[])if(!key.legacy&&key.secretRef)refs.add(key.secretRef);
  const cleanup=[];
  for(const ref of refs)try{await deleteUnreferencedCredential(ref);}catch(error){cleanup.push(safeError(error));}
  await syncProviderOrLog();
  return cleanup.length?{...removed.public,warning:`站点已删除，但 ${cleanup.length} 个旧密钥未能清理：${cleanup[0]}`} : removed.public;
  });
}

function loginStamp(site, accountId) {
  const account = site.accounts.find(item => item.id === accountId);
  return JSON.stringify({baseUrl:site.baseUrl,family:site.family,profilePath:site.profilePath,
    checkinStatusPath:site.checkinStatusPath,checkinPath:site.checkinPath,enabled:site.enabled,
    account:account ? {id:account.id,name:account.name,userId:account.userId,authType:account.authType,
      enabled:account.enabled,routed:account.routed,vaultRef:account.vaultRef,
      credentialSaved:account.credentialSaved,modelKeySaved:account.modelKeySaved,useLoginTokenForModels:account.useLoginTokenForModels} : null});
}

function assertLoginImport(capture, site) {
  if (capture.saveDeadline) loginTimeLeft(capture.saveDeadline);
  if (loginCaptures.get(capture.id) !== capture || Date.now() >= capture.preview.expiresAt) throw new Error('登录态预览已过期，请重新抓取。');
  if (loginStamp(site, capture.preview.accountId) !== capture.stamp) throw new Error('站点或账号已修改，请重新抓取登录态。');
}

function rejectLoginSecretEcho(profile,candidates) {
  const values = candidates.flatMap(candidate => {
    if (candidate.authType === 'cookie') return [candidate.credential,...candidate.credential.split(';').map(part => part.slice(part.indexOf('=')+1).trim())];
    const parts = credentialParts(candidate.credential);
    return [parts.accessToken,parts.refreshToken];
  }).filter(Boolean);
  if ([profile.user,profile.userId].some(value => values.some(secret => String(value).includes(secret)))) {
    throw Object.assign(new Error('站点返回的账号资料包含敏感字段，已停止导入，请使用手动授权。'),{code:'LOGIN_SECRET_ECHO'});
  }
}

async function captureLogin(params) {
  if (params.confirmed !== true) throw new Error('请先确认只读取此站点的本人登录态。');
  const siteId = text(params.siteId, '站点', 80);
  const accountId = params.accountId ? text(params.accountId, '账号', 80) : '';
  const deadline = Date.now()+50_000;
  if (siteLocks.has('login-capture:'+siteId)) throw new Error('此站点正在抓取登录态，请等待本次结果。');
  return locked('login-capture:'+siteId, async () => {
    const state = await readState();
    const site = findSite(state, siteId);
    const existing = accountId ? findAccount(state,siteId,accountId) : null;
    if (!existing && site.accounts.length >= 20) throw new Error('每站最多 20 个账号，请选择已有账号。');
    const stamp = loginStamp(site,accountId);
    const candidates = await readBrowserLogin(hostCall,site,params.sessionId,deadline);
    const verified = [];
    let mismatch = false;
    for (const candidate of candidates) {
      const parts = credentialParts(candidate.credential);
      const target = {id:accountId || 'preview',name:existing?.name || '网页登录账号',authType:candidate.authType,
        userId:existing?.userId || candidate.userId || '',_credential:parts.accessToken,_refreshToken:'',_noPersistRefresh:true,_requireUserId:true,_loginDeadline:deadline,_loginCandidates:candidates};
      const started = Date.now();
      const response = await requestJson(site,target,site.profilePath,{method:'GET',noRefresh:true});
      if (!panelOK(response,site) || !isRecord(response.json?.data) || response.json.data.id == null) continue;
      if (existing?.userId && String(response.json.data.id) !== existing.userId) { mismatch = true; continue; }
      let profile;
      try { profile = parseProfile(site,target,response,Date.now()-started); } catch (error) { if (error.code === 'LOGIN_SECRET_ECHO') throw error; continue; }
      verified.push({candidate,profile,target});
    }
    if (!verified.length) throw new Error(mismatch ? '网页登录账号与所选账号不匹配。请切换网页登录账号，或选择新建账号；原授权未变更。' : '未能验证网页登录态。请确认已登录、站点类型和资料接口正确；HttpOnly Cookie、过期令牌或特殊鉴权需手动授权。原授权未变更。');
    if (new Set(verified.map(item => item.profile.userId)).size !== 1) throw new Error('网页存在多个账号的登录态，无法唯一确认。请退出其他账号或选择已有账号后重试。');
    const {candidate,profile,target} = verified[0];
    let balance = profile.balance;
    if (balance !== null && !profile.directBalance) balance /= profile.quotaPerUnit || await configuredQuota(site,target);
    const currentSite = findSite(await readState(),siteId);
    if (loginStamp(currentSite,accountId) !== stamp) throw new Error('站点或账号已修改，请重新抓取登录态。');
    for (const [id,capture] of loginCaptures) {
      if (capture.preview.siteId === siteId && capture.preview.accountId === accountId && !capture.saving) {
        clearTimeout(capture.timer); loginCaptures.delete(id);
      }
    }
    if (loginCaptures.size >= 20) throw new Error('待确认登录态过多，请先关闭其他导入窗口。');
    loginTimeLeft(deadline);
    const id = randomId(), expiresAt = Date.now()+5*60_000;
    const preview = {siteId,accountId,siteName:site.name,name:profile.user,userId:profile.userId,
      authType:candidate.authType,balance,source:candidate.source,expiresAt};
    const capture = {id,preview,stamp,credential:candidate.credential,saving:false};
    capture.timer = setTimeout(() => loginCaptures.delete(id),5*60_000);
    capture.timer.unref();
    loginCaptures.set(id,capture);
    return {captureId:id,preview:{...preview}};
  });
}

async function saveLogin(params) {
  if (params.confirmed !== true) throw new Error('请确认预览中的账号后再保存登录态。');
  const capture = loginCaptures.get(params.captureId);
  if (!capture) throw new Error('登录态预览已过期或取消，请重新抓取。');
  if (capture.saving) throw new Error('正在保存登录态，请等待结果。');
  capture.saving = true;
  capture.saveDeadline = Date.now()+50_000;
  try {
    const site = findSite(await readState(),capture.preview.siteId);
    assertLoginImport(capture,site);
    const account = capture.preview.accountId ? findAccount({sites:[site]},site.id,capture.preview.accountId) :
      {name:text(params.name || capture.preview.name,'账号名称',100),enabled:true,routed:false};
    const useLoginTokenForModels = account.modelKeySaved ? account.useLoginTokenForModels : capture.preview.authType !== 'cookie';
    return await saveAccount({siteId:site.id,account:{...account,authType:capture.preview.authType,userId:capture.preview.userId,
      useLoginTokenForModels,routed:account.modelKeySaved ? account.routed : useLoginTokenForModels},credential:capture.credential},capture);
  } finally {
    clearTimeout(capture.timer);
    loginCaptures.delete(capture.id);
  }
}

async function saveAccount(params, loginImport = null) {
  const siteId = text(params.siteId, '站点', 80);
  const accountId = typeof params.account?.id === 'string' ? params.account.id : '';
  return locked('site:'+siteId,async()=>{
    if (!accountId) return saveAccountUnlocked(params, loginImport);
    const lockKey = `${siteId}:${accountId}`;
    if (startedCheckins.has(lockKey)) throw new Error('该账号有签到任务正在进行，请完成后再编辑');
    return locked(lockKey, async () => {
      if (startedCheckins.has(lockKey)) throw new Error('该账号有签到任务正在进行，请完成后再编辑');
      return saveAccountUnlocked(params, loginImport);
    });
  });
}

async function saveAccountUnlocked(params, loginImport = null) {
  const siteId = text(params.siteId, '站点', 80);
  const incoming = params.account;
  if (!isRecord(incoming)) throw new Error('账号配置无效');
  let accountId = incoming.id || '';
  const rawCredential = typeof params.credential === 'string' ? params.credential.trim() : '';
  const key = String(params.modelKey || '').trim().replace(/^Bearer\s+/i, '');
  if (key && !/^[\x21-\x7e]{1,4096}$/.test(key)) throw new Error('模型 API Key 格式无效');
  let verified, snapshot, verifiedCredential = '', verifiedRefreshToken = '';
  if (rawCredential) {
    validateCredential(rawCredential);
    snapshot = findSite(await readState(), siteId);
    if (loginImport) assertLoginImport(loginImport, snapshot);
    if (snapshot.family === 'sub2api' || loginImport) {
      const existing = accountId ? snapshot.accounts.find(a => a.id === accountId) : null;
      if (!accountId) accountId = randomId();
      const parts=credentialParts(rawCredential);
      const candidate = { id:accountId, name:incoming.name, userId:existing?.userId || (incoming.userId ? checkedUserId(incoming.userId) : ''),
        authType:incoming.authType || existing?.authType || 'bearer', _credential:parts.accessToken, _refreshToken:parts.refreshToken,
        vaultRef:existing?.vaultRef || '', _noPersistRefresh:true };
      const access = parts.accessToken.replace(/^Bearer\s+/i, '');
      if (/^sk-/i.test(access) || access === key) throw new Error('模型 API Key 不能用于签到，请填写站点签发的面板访问令牌。');
      if (!parts.refreshToken && candidate.authType !== 'cookie' && !/^[\x21-\x7e]+$/.test(access)) throw new Error('面板访问令牌格式无效。');
      if (loginImport) {
        candidate.userId = loginImport.preview.userId; candidate._requireUserId = true;
        candidate._loginDeadline = loginImport.saveDeadline;
      }
      verified = await readStatus(snapshot, candidate, undefined, undefined, !!loginImport);
      verifiedCredential = candidate._credential;
      verifiedRefreshToken = candidate._refreshToken || '';
      if (loginImport && verified.userId !== loginImport.preview.userId) throw new Error('登录账号已变化，请重新抓取登录态。');
      if (verified.balance !== null && !verified.directBalance) verified.balance /= verified.quotaPerUnit || (snapshot.family === 'sub2api' ? 1 : await configuredQuota(snapshot, candidate));
    }
  }
  if (!accountId) accountId = randomId();
  let stagedVault = '';
  let oldVault = '';
  let oldCredentialSaved = false;
  let oldModelKeySaved = false;
  let replaceVault = false;
  let result;
  try {
    result = await withState(async state => {
    const site = findSite(state, siteId);
    const old = site.accounts.find(item => item.id === accountId);
    if (loginImport) assertLoginImport(loginImport, site);
    if (!old && site.accounts.length >= 20) throw new Error('每站最多 20 个账号');
    if (snapshot && (snapshot.baseUrl !== site.baseUrl || snapshot.profilePath !== site.profilePath || snapshot.family !== site.family ||
      snapshot.accounts.find(a => a.id === accountId)?.vaultRef !== old?.vaultRef)) throw new Error('站点或账号已在验证期间变更，请重新打开账号设置');
    if (old && incoming.authType && old.authType !== incoming.authType && !rawCredential) throw new Error('鉴权方式变化后，请重新输入对应凭据');
    oldVault = old ? vaultId(site, old) : '';
    oldCredentialSaved = old?.credentialSaved === true;
    oldModelKeySaved = old?.modelKeySaved === true;
    replaceVault = !old || !!rawCredential || !!key || params.clearModelKey === true;
    const userId = site.family === 'sub2api' ? (old?.userId || verified?.userId || incoming.userId || '') : incoming.userId ?? old?.userId;
    const identityChanged = !loginImport && !!old && String(userId || '') !== old.userId;
    const authType = incoming.authType ?? old?.authType ?? 'bearer';
    const useLoginTokenForModels = incoming.useLoginTokenForModels ?? (rawCredential && !old?.modelKeySaved && authType !== 'cookie');
    const account = normalizeAccount({ ...old, name:incoming.name, userId, authType,
      enabled:incoming.enabled, routed:incoming.routed, useLoginTokenForModels,
      id:accountId, vaultRef:replaceVault ? randomId() : old.vaultRef,
      credentialSaved: !!rawCredential || old?.credentialSaved,
      modelKeySaved: !!key || (!params.clearModelKey && old?.modelKeySaved) });
    if (verified && String(verified.userId || '') !== String(account.userId || '')) throw new Error('站点返回的面板账号 ID 与当前账号不符，请核对站点和账号。');
    if (incoming.routed && !account.modelKeySaved && !account.useLoginTokenForModels) throw new Error('加入网关需要独立的模型 API Key，或启用网页登录令牌用于模型调用');
    if (account.routed && !/^https:\/\/.*\/v1(?:\/models)?$/.test(site.modelsBase)) throw new Error('网关需要 HTTPS 且以 /v1 结尾的模型基址');
    const id = vaultId(site, account);
    try {
      if (rawCredential) {
        const parts=credentialParts(rawCredential);
        const accessToken = verifiedCredential || parts.accessToken;
        const refreshToken = verifiedCredential ? verifiedRefreshToken : parts.refreshToken;
        let saved=refreshToken?JSON.stringify({accessToken,refreshToken}):accessToken;
        if (!loginImport && account.authType === 'bearer' && old?.authType === 'bearer' && site.family==='sub2api' && !refreshToken && oldCredentialSaved) {
          const previous=credentialParts(await loadCredential(oldVault));
          if (previous.refreshToken) saved=JSON.stringify({accessToken,refreshToken:previous.refreshToken});
        }
        await saveCredential(id,saved);
        stagedVault = id;
      }
      else if (oldCredentialSaved && replaceVault) { await saveCredential(id, await loadCredential(oldVault)); stagedVault = id; }
      if (key) { await saveCredential(id + '.models', key); stagedVault = id; }
      else if (oldModelKeySaved && !params.clearModelKey && replaceVault) { await saveCredential(id + '.models', await loadCredential(oldVault + '.models')); stagedVault = id; }
    } catch (error) {
      if (stagedVault) await Promise.all([deleteCredential(stagedVault),deleteCredential(stagedVault + '.models')].map(task => task.catch(() => {})));
      throw error;
    }
    const modelAuthChanged = !!old && old.useLoginTokenForModels !== account.useLoginTokenForModels;
    if (key || params.clearModelKey || identityChanged || modelAuthChanged) {
      account.models = [];
      account.catalogLatencyMs = null;
      account.generationLatencyMs = null;
      account.latencyMs = null;
    }
    if (identityChanged) Object.assign(account, {checkedDate:'',lastBalance:null,totalIncome:0,balanceUpdatedAt:0,routed:false});
    if (verified) applyProfile(account, verified);
    if (loginImport) assertLoginImport(loginImport, site);
    if (old) site.accounts[site.accounts.indexOf(old)] = account;
    else site.accounts.push(account);
    return { account: redact(account), state: uiPublicState(state) };
    });
  } catch (error) {
    if (stagedVault) await Promise.all([deleteCredential(stagedVault),deleteCredential(stagedVault + '.models')].map(task => task.catch(() => {})));
    throw error;
  }
  if (replaceVault && oldVault) {
    if (oldCredentialSaved) await deleteUnreferencedCredential(oldVault).catch(error=>hostCall('host.log',{level:'warn',tag:'checkin-gateway',message:`旧账号凭据清理失败：${safeError(error)}`} ).catch(()=>{}));
    if (oldModelKeySaved) await deleteUnreferencedCredential(oldVault + '.models').catch(error=>hostCall('host.log',{level:'warn',tag:'checkin-gateway',message:`旧模型凭据清理失败：${safeError(error)}`} ).catch(()=>{}));
  }
  await syncProviderOrLog();
  return result;
}

async function forgetAccount(site, account) {
  const id = vaultId(site, account);
  if (account.credentialSaved) await deleteUnreferencedCredential(id);
  if (account.modelKeySaved) await deleteUnreferencedCredential(id + '.models');
}

async function removeAccount(params) {
  const siteId = text(params.siteId, '站点', 80);
  const accountId = text(params.accountId, '账号', 80);
  return locked('site:'+siteId,()=>locked(`${siteId}:${accountId}`,async()=>{
    if (startedCheckins.has(`${siteId}:${accountId}`)) throw new Error('该账号有签到任务正在进行，请完成后再删除');
    const removed = await withState(state => {
      const site = findSite(state, siteId);
      const account = findAccount(state, siteId, accountId);
      site.accounts = site.accounts.filter(item => item.id !== accountId);
      state.ledger = state.ledger.filter(entry => entry.accountId !== accountId || entry.siteId !== siteId);
      return {public:publicState(state), site, account};
    });
    await forgetAccount(removed.site, removed.account).catch(error=>hostCall('host.log',{level:'warn',tag:'checkin-gateway',message:`账号密钥清理失败：${safeError(error)}`} ).catch(()=>{}));
    await syncProviderOrLog();
    return removed.public;
  }));
}

function encryptBackup(clearText, passphrase) {
  if (typeof passphrase !== 'string' || passphrase.length < 8) throw new Error('加密备份口令至少 8 个字符');
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.pbkdf2Sync(passphrase, salt, 250_000, 32, 'sha256');
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(clearText, 'utf8'), cipher.final()]);
  return { version: 1, algorithm: 'AES-256-GCM', kdf: 'PBKDF2-SHA256', iterations: 250000, salt: salt.toString('base64'), iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: ciphertext.toString('base64') };
}

function decryptBackup(value, passphrase) {
  if (!isRecord(value) || value.algorithm !== 'AES-256-GCM' || value.kdf !== 'PBKDF2-SHA256' || value.iterations !== 250_000) throw new Error('加密备份格式不受支持');
  const decode = item => {
    if (typeof item !== 'string' || item.length > 20_000_000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(item)) throw new Error('加密备份格式无效');
    return Buffer.from(item, 'base64');
  };
  const salt = decode(value.salt);
  const iv = decode(value.iv);
  const tag = decode(value.tag);
  const ciphertext = decode(value.data);
  if (salt.length !== 16 || iv.length !== 12 || tag.length !== 16 || ciphertext.length > 12_000_000) throw new Error('加密备份数据无效');
  const key = crypto.pbkdf2Sync(passphrase, salt, value.iterations, 32, 'sha256');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

function csvCell(value) {
  let text = String(value ?? '');
  if (/^[\s]*[=+@-]/.test(text)) text = "'" + text;
  return '"' + text.replace(/"/g, '""') + '"';
}

async function exportRequests(params) {
  if (!Array.isArray(params.logs) || params.logs.length < 1 || params.logs.length > 30) throw new Error('请求记录数量无效');
  const columns = [['时间','at'],['Request ID','requestId'],['状态','ok'],['HTTP 状态码','status'],['耗时 ms','ms'],['模型','model'],['方法','method'],['接口','path'],['站点','siteName'],['账号','accountName'],['输入 Token','inputTokens'],['输出 Token','outputTokens'],['总 Token','tokens']];
  const logs = params.logs.map(item => {
    if (!isRecord(item) || typeof item.ok !== 'boolean') throw new Error('请求记录格式无效');
    const stringField = (key, max) => {
      const value = item[key] ?? '';
      if (typeof value !== 'string' || value.length > max || /[\r\n\x00]/.test(value)) throw new Error('请求记录格式无效');
      return value;
    };
    const numberField = (key, max = Number.MAX_SAFE_INTEGER) => {
      const value = item[key];
      if (value == null) return null;
      if (!Number.isSafeInteger(value) || value < 0 || value > max) throw new Error('请求记录格式无效');
      return value;
    };
    const at = stringField('at', 40);
    if (!Number.isFinite(Date.parse(at))) throw new Error('请求记录格式无效');
    const requestId = stringField('requestId', 36);
    const method = stringField('method', 4);
    const path = stringField('path', 32);
    if (!/^[0-9a-f-]{36}$/i.test(requestId) || !['GET','POST'].includes(method) || !['/v1/models','/v1/chat/completions','/v1/responses','/other'].includes(path)) throw new Error('请求记录格式无效');
    return {at,requestId,ok:item.ok,status:numberField('status',599),ms:numberField('ms'),model:stringField('model',200),method,path,siteName:stringField('siteName',100),accountName:stringField('accountName',100),inputTokens:numberField('inputTokens'),outputTokens:numberField('outputTokens'),tokens:numberField('tokens')};
  });
  const content = '\uFEFF' + [columns.map(([name]) => csvCell(name)).join(','), ...logs.map(item => columns.map(([,key]) => csvCell(key === 'ok' ? item.ok ? '成功' : '失败' : item[key])).join(','))].join('\r\n');
  const name = `checkin-gateway-requests-${new Date().toISOString().slice(0,10)}.csv`;
  await hostCall('host.fs.mkdir', {path:'data://exports'});
  const saved = await hostCall('host.fs.write', {path:`data://exports/${name}`,content});
  if (saved?.ok === false) throw new Error('请求日志文件保存失败');
  return {name,count:logs.length,path:`data://exports/${name}`};
}

function backupState(state) {
  const copy = JSON.parse(JSON.stringify(state));
  for (const site of copy.sites) {
    for (const account of site.accounts) delete account.vaultRef;
    for (const key of site.modelKeys || []) {
      delete key.secretRef;
      if (!key.legacy) key.missingSecret = true;
    }
  }
  return copy;
}

function modelKeyBackupId(siteId, keyId) {
  return `${siteId}:${keyId}`;
}

function validBackupSecretMap(value) {
  return isRecord(value) && Object.values(value).every(secret =>
    typeof secret === 'string' && secret.trim() && !/[\r\n]/.test(secret) && secret.length <= 32_000 && Buffer.byteLength(secret) <= 65_536
  );
}

function splitBackupSecrets(value) {
  if (!isRecord(value)) return { credentials: {}, modelKeyCredentials: {} };
  if (Object.hasOwn(value, 'accounts') || Object.hasOwn(value, 'modelKeys')) {
    return {
      credentials: value.accounts || {},
      modelKeyCredentials: value.modelKeys || {}
    };
  }
  return { credentials: value, modelKeyCredentials: {} };
}

async function exportBackup(params) {
  const state = await readState();
  const backup = { format: 'checkin-gateway-backup', version: 1, exportedAt: new Date().toISOString(), state: backupState(state) };
  if (params.includeCredentials === true) {
    const passphrase = typeof params.passphrase === 'string' ? params.passphrase : '';
    if (passphrase.length < 8) throw new Error('导出包含凭据时必须设置至少 8 个字符的加密口令');
    const credentials = {};
    const modelKeyCredentials = {};
    for (const site of state.sites) {
      for (const account of site.accounts) {
        const id = `${site.id}.${account.id}`;
        if (account.credentialSaved) credentials[id] = await loadCredential(vaultId(site, account));
        if (account.modelKeySaved) credentials[id + '.models'] = await loadCredential(vaultId(site, account) + '.models');
      }
      for (const key of site.modelKeys || []) {
        if (key.legacy) continue;
        try {
          modelKeyCredentials[modelKeyBackupId(site.id, key.id)] = await loadCredential(key.secretRef);
        } catch {
          throw new Error(`模型 Key「${key.label}」的密钥不可读取，无法生成完整凭据备份`);
        }
      }
    }
    return JSON.stringify({ format:'checkin-gateway-encrypted', version:1,
      payload:encryptBackup(JSON.stringify({ ...backup, secrets:{accounts:credentials,modelKeys:modelKeyCredentials} }), passphrase) });
  }
  return JSON.stringify(backup, null, 2);
}

function parseBackup(params) {
  let incoming;
  try { incoming = JSON.parse(text(params.text, '备份内容', 4_194_304)); }
  catch { throw new Error('备份 JSON 无效或过大'); }
  let credentials = {};
  let modelKeyCredentials = {};
  if (incoming?.format === 'checkin-gateway-encrypted' && incoming.version === 1) {
    try { incoming = JSON.parse(decryptBackup(incoming.payload, params.passphrase)); }
    catch { throw new Error('口令错误或备份损坏'); }
    ({credentials, modelKeyCredentials} = splitBackupSecrets(incoming.secrets));
  }
  if (!isRecord(incoming) || incoming.format !== 'checkin-gateway-backup' || incoming.version !== 1) throw new Error('不支持此备份格式');
  const next = validateState(incoming.state);
  next.settings.autoStart = next.settings.autoCheckin = next.settings.overlayEnabled = false;
  if (incoming.credentials) {
    const clear = decryptBackup(incoming.credentials, params.passphrase || '');
    ({credentials, modelKeyCredentials} = splitBackupSecrets(JSON.parse(clear)));
  }
  if (!validBackupSecretMap(credentials) || !validBackupSecretMap(modelKeyCredentials)) throw new Error('备份中的凭据格式无效');
  return {next, credentials, modelKeyCredentials};
}

async function importBackup(params) {
  const {next, credentials, modelKeyCredentials} = parseBackup(params);
  return locked('__overlay__',()=>locked('__gateway__', () => locked('__state__', async () => {
    if (startedCheckins.size || relay?.status().running) throw new Error('请先停止网关并等待签到完成');
    let previous = null;
    try { previous = await readState(); }
    catch (error) { if (params.recovery !== true) throw error; }
    const staged = [];
    try {
      for (const site of next.sites) {
        for (const account of site.accounts) {
          const id = `${site.id}.${account.id}`;
          account.vaultRef = randomId();
          account.credentialSaved = !!credentials[id];
          account.modelKeySaved = !!credentials[id + '.models'];
          account.routed = false;
          for (const suffix of ['', '.models']) if (credentials[id + suffix]) {
            await saveCredential(account.vaultRef + suffix, credentials[id + suffix]);
            staged.push(account.vaultRef + suffix);
          }
        }
        for (const key of site.modelKeys || []) {
          if (key.legacy) {
            const account = site.accounts.find(item => item.id === key.legacyAccountId);
            if (!account) {
              key.routed = false;
              key.missingSecret = true;
              key.disabledReason = '关联账号不存在';
              continue;
            }
            key.secretRef = accountSecretRef(site, account);
            key.missingSecret = account.credentialSaved !== true && account.modelKeySaved !== true;
            continue;
          }
          const routed = key.routed === true;
          const secret = modelKeyCredentials[modelKeyBackupId(site.id, key.id)];
          key.secretRef = `m${randomId()}`;
          key.missingSecret = !secret;
          if (secret) {
            await saveCredential(key.secretRef, secret);
            staged.push(key.secretRef);
            key.routed = routed;
            if (key.disabledReason === '备份未包含模型密钥') key.disabledReason = '';
          } else {
            key.routed = false;
            key.disabledReason = '备份未包含模型密钥';
          }
        }
      }
      await writeState(next);
    } catch (error) {
      for (const key of staged) await deleteCredential(key).catch(() => {});
      throw error;
    }
    if (previous) {
      for (const site of previous.sites) {
        for (const account of site.accounts) await forgetAccount(site, account).catch(() => {});
        for (const key of site.modelKeys || []) if (!key.legacy && key.secretRef) await deleteUnreferencedCredential(key.secretRef).catch(() => {});
      }
    }
    await hostCall('host.overlay.close',{surface:'pocket'}).catch(()=>{});
    return uiPublicState(next);
  })));
}

const toolHandlers = {
  'tools.state': async params => {
    if (params.accountId && !params.siteId) throw new Error('指定账号时必须同时指定 siteId');
    const state = await readState();
    const result = publicState(state);
    if (params.siteId) {
      const selected = findSite(result, params.siteId);
      result.sites = [selected];
      result.ledger = result.ledger.filter(item => item.siteId === selected.id);
      if (params.accountId) result.selected = findAccount(result, params.siteId, params.accountId);
    }
    return result;
  },
  'tools.checkin': async params => {
    if (typeof params.siteId !== 'string' || !params.siteId.trim()) throw new Error('必须指定一个站点');
    return runCheckins({ ...params, notify: params.notify === true });
  },
  'tools.refresh': refreshAccounts,
  'tools.models': fetchModels,
  'tools.probe': probeSite,
  'tools.gateway': async params => {
    if (!['status','start','stop'].includes(params.action)) throw new Error('AI 工具仅支持 status、start、stop；密钥复制、重置和网关设置只能在管理页面执行');
    const state = await gateway(params);
    const eligible = await routes();
    return {gateway:state.gateway, routes:eligible.length,
      models:new Set(eligible.flatMap(route=>route.models)).size};
  }
};

function namespaceModelRoutes(routes) {
  const idsByName = new Map();
  for (const route of routes) {
    const name = route.siteName || route.siteId;
    if (!idsByName.has(name)) idsByName.set(name, new Set());
    idsByName.get(name).add(route.siteId);
  }
  const namespaces = new Map();
  const used = new Set();
  for (const route of routes) {
    if (namespaces.has(route.siteId)) continue;
    const name = route.siteName || route.siteId;
    let namespace = idsByName.get(name).size > 1 ? `${name} (${route.siteId})` : name;
    while (used.has(namespace)) namespace += ` (${route.siteId})`;
    namespaces.set(route.siteId, namespace);
    used.add(namespace);
  }
  return routes.map(route => {
    const models = [];
    const modelMap = Object.create(null);
    for (const model of new Set(route.models || [])) {
      if (typeof model !== 'string' || !model.trim()) continue;
      const name = `${namespaces.get(route.siteId)}/${model}`;
      if (name.length > 200) continue;
      models.push(name);
      modelMap[name] = model;
    }
    return {...route, models, modelMap};
  });
}

async function routes() {
  const state = await readState();
  const list = [];
  for (const {site,key:keyInfo,models,modelMap} of resolvedRoutes(state)) {
    try {
        const base = routeBase(site);
        const key = await loadKeyCredential(site,keyInfo);
        list.push({siteId:site.id,providerId:site.id,accountId:keyInfo.ownerAccountId||keyInfo.legacyAccountId||keyInfo.id,siteName:site.name,accountName:keyInfo.label||site.name,
          keyId:keyInfo.id,keyLabel:keyInfo.label,secretRef:keyInfo.secretRef,base,key,models,
          generationLatencyMs:keyInfo.stats.lastLatencyMs,latencyMs:keyInfo.stats.lastLatencyMs??Infinity,protocol:keyInfo.protocol||site.upstreamProtocol,
          clientProfile:keyInfo.clientProfile||site.clientProfile,
          strategy:state.settings.strategy !== 'inherit' ? state.settings.strategy : (keyInfo.strategy || site.keyStrategy || 'order'),
          weight:keyInfo.weight,priority:keyInfo.priority,
          cooldownUntil:keyInfo.cooldownUntil,forceBearer:keyInfo.credentialType==='login-token',contextPolicy:site.contextPolicy,turnGuard:site.turnGuard,
          retryServerErrors:site.retryServerErrors,allowCrossProviderFallback:site.allowCrossProviderFallback,modelMap});
    } catch { /* Skip missing secrets. */ }
  }
  return list;
}

async function gateway(params) {
  return locked('__gateway__', async () => {
    const saved = await readState();
    const {settings} = saved;
    const running = relay?.status().running;
    if (params.action === 'status') {
      return uiPublicState(saved);
    }
    if (params.action === 'stop') {
      const active=relay?.status().active||0;
      if(active&&params.forceStop!==true&&params.confirmedActive!==active)throw new Error(`网关现在有 ${active} 个进行中请求，请刷新状态并确认停止。`);
      await relay?.stop();
      relay = undefined;
      await setProviderKey('');
      await clearProviderModels();
    }
    else if (params.action === 'save') {
      const {strategy: mode, autoStart, defaultSiteId = settings.defaultSiteId || ''} = params;
      if (params.port !== undefined && Number(params.port) !== GATEWAY_PORT) throw new Error('网关端口固定为 18947，以保持 Provider 地址一致');
      if (!['inherit','order','round','priority','weighted','latency'].includes(mode)) throw new Error('未知路由策略');
      if (defaultSiteId && !saved.sites.some(site => site.id === defaultSiteId)) throw new Error('找不到默认上游站点');
      await withState(state => Object.assign(state.settings, {port:GATEWAY_PORT, strategy:mode, defaultSiteId, autoStart:autoStart === true}));
      strategy = mode;
      if (running) await synchronizeProviderModels();
    } else if (params.action === 'reset') {
      if (running) throw new Error('重置密钥前请先停止网关');
      await saveCredential('local-gateway', crypto.randomBytes(32).toString('hex'));
      await setProviderKey('');
    } else if (params.action === 'copy') {
      if (!running) throw new Error('请先启动网关');
      await hostCall('host.clipboard.write', {text:await loadCredential('local-gateway')});
      return {copied:true};
    } else if (params.action === 'start' || (params.action === 'boot' && settings.autoStart)) {
      const defaultSiteId = params.defaultSiteId === undefined ? settings.defaultSiteId || '' : params.defaultSiteId;
      const mode = params.strategy === undefined ? settings.strategy : params.strategy;
      const autoStart = params.autoStart === undefined ? settings.autoStart : params.autoStart === true;
      if (!['inherit','order','round','priority','weighted','latency'].includes(mode)) throw new Error('未知路由策略');
      if (defaultSiteId && !saved.sites.some(site => site.id === defaultSiteId)) throw new Error('找不到默认上游站点');
      if (params.defaultSiteId !== undefined || params.strategy !== undefined || params.autoStart !== undefined) {
        await withState(state => Object.assign(state.settings, {port:GATEWAY_PORT, strategy:mode, defaultSiteId, autoStart}));
      }
      strategy = mode;
      if (running && (params.defaultSiteId !== undefined || params.strategy !== undefined)) await synchronizeProviderModels();
      if (!running) {
        if (!(await routes()).length) throw new Error('请在账号中填写模型密钥、勾选加入网关，并拉取模型');
        const stored = await hostCall('host.secrets.get', {key:secretKey('local-gateway')});
        let key = typeof stored === 'string' ? stored : stored?.value || stored?.secret;
        if (!key) {
          key = crypto.randomBytes(32).toString('hex');
          await saveCredential('local-gateway', key);
        }
        const candidate = createRelay({
          port: GATEWAY_PORT,
          routes,
          strategy: () => strategy,
          onModelResult: async (model, elapsedMs, succeeded, route) => {
            if (!succeeded || !route?.siteId || !route?.accountId) return;
            await withState(state => {
              const account=state.sites.find(site=>site.id===route.siteId)?.accounts.find(account=>account.id===route.accountId);
              if (account) { account.generationLatencyMs = elapsedMs; account.latencyMs = elapsedMs; }
            });
          },
          onKeyResult: async (route, result) => {
            if (!route?.siteId || !route?.keyId || !route?.secretRef || result?.classification?.kind === 'aborted') return;
            const now = Date.now(), day = today();
            await withState(state => { applyKeyResult(state, route, result, now, day); });
          }
        });
        await candidate.start(key);
        relay = candidate;
        try {
          await setProviderKey(key);
          await synchronizeProviderModels();
        } catch (error) {
          await hostCall('host.log', {level:'warn', tag:'checkin-gateway', message:`Provider 同步失败，网关仍在本机运行：${safeError(error)}`}).catch(() => {});
        }
      }
    }
    return uiPublicState(await readState());
  });
}

async function setProviderKey(value) {
  try {
    await hostCall('host.providers.setApiKey', {providerId:PROVIDER_ID, apiKey:value});
  } catch (error) {
    if (!/METHOD_UNKNOWN|PROVIDER_NOT_FOUND/i.test(`${error.code || ''} ${error.message || ''}`)) throw error;
  }
}

async function listProviderModels() {
  const response = await hostCall('host.providers.listModels', {providerId:PROVIDER_ID});
  return Array.isArray(response?.models) ? response.models : [];
}

async function clearProviderModels() {
  const existing = await listProviderModels();
  for (const name of existing) await hostCall('host.providers.deleteModel', {providerId:PROVIDER_ID, model:name});
}

async function synchronizeProviderModels() {
  const active = await routes();
  const wanted = [...new Set(active.flatMap(route => route.models).filter(model => typeof model === 'string' && model.trim() && model.length <= 200))];
  const existing = await listProviderModels();
  for (const name of existing) if (!wanted.includes(name)) await hostCall('host.providers.deleteModel', {providerId:PROVIDER_ID, model:name});
  for (const name of wanted) if (!existing.includes(name)) await hostCall('host.providers.addModel', {providerId:PROVIDER_ID, model:name});
  return wanted;
}

async function syncProviderOrLog() {
  if (!relay?.status().running) return;
  try { await locked('__gateway__', synchronizeProviderModels); }
  catch (error) { try { await hostCall('host.log', {level:'warn', tag:'checkin-gateway', message:`同步网关 Provider 模型失败：${safeError(error)}`}); } catch {} }
}

function contextProtectionSummary(state) {
  const routed = new Set(resolvedRoutes(state).map(route => route.siteId));
  const sites = state.sites.filter(site => routed.has(site.id));
  return {
    scope:state.settings.defaultSiteId ? 'selected' : 'all',
    routeSites:sites.length,
    contextSites:sites.filter(site => site.contextPolicy.enabled).length,
    turnGuardSites:sites.filter(site => site.turnGuard.enabled).length
  };
}

async function pocket() {
  const state = await readState();
  const day = today();
  const accounts = state.sites.filter(s => s.enabled).flatMap(s => s.accounts.filter(a => a.enabled));
  const eligible = accounts.filter(a => a.credentialSaved);
  const known = accounts.filter(a => Number.isFinite(a.lastBalance));
  const gateway = gatewayStatus();
  const keyPool = keyPoolSummary(state);
  return {
    checked:eligible.filter(a => a.checkedDate === day).length, eligible:eligible.length,
    attention:eligible.filter(a => a.lastError && a.checkedDate !== day).length,
    balance:known.length ? known.reduce((sum, a) => sum + a.lastBalance, 0) : null,
    balanceKnown:known.length, accounts:accounts.length,
    balanceUpdatedAt:known.length && known.every(a => a.balanceUpdatedAt > 0) ? Math.min(...known.map(a => a.balanceUpdatedAt)) : null,
    rewardsToday:state.ledger.filter(item => item.date === day).reduce((sum, item) => sum + item.reward, 0),
    busy:startedCheckins.size > 0, checkinProgress:checkinProgress ? {...checkinProgress} : null, ...gateway, keyPool,
    contextProtection:contextProtectionSummary(state), recent:gateway.recent.slice(0, 8)
  };
}

async function overlayMessage(params) {
  const payload = params.payload || params.args?.payload || params.args || params;
  if (payload.type !== 'refresh') return {};
  const snapshot = await pocket();
  if (Number.isSafeInteger(payload.revision)) snapshot.revision = payload.revision;
  await hostCall('host.overlay.postMessage', {surface:'pocket', payload:{type:'state', ...snapshot}});
  return {};
}

async function setOverlayEnabled(params) {
  if (typeof params.enabled !== 'boolean') throw new Error('悬浮窗状态无效');
  return locked('__overlay__', async () => {
    if (params.enabled) {
      const created = await hostCall('host.overlay.create', {surface:'pocket',visibilityPolicy:'always'});
      if (created?.ok === false) throw new Error('宿主未创建悬浮窗，请检查浮层授权');
      try {
        return await withState(state => {
          state.settings.overlayEnabled = true;
          return uiPublicState(state);
        });
      } catch (error) {
        await hostCall('host.overlay.close', {surface:'pocket'}).catch(() => {});
        throw error;
      }
    }
    const closed = await hostCall('host.overlay.close', {surface:'pocket'});
    if (closed?.ok === false) throw new Error('宿主未关闭悬浮窗，请重试');
    try {
      return await withState(state => {
        state.settings.overlayEnabled = false;
        return uiPublicState(state);
      });
    } catch (error) {
      await hostCall('host.overlay.create', {surface:'pocket',visibilityPolicy:'always'}).catch(() => {});
      throw error;
    }
  });
}

const hookHandlers = {
  'overlay.message': overlayMessage,
  'hooks.boot': async () => {
    if (checkinController.signal.aborted) checkinController = new AbortController();
    startScheduler();
    const logs=[];
    try { await gateway({action:'boot'}); } catch (error) { logs.push(safeError(error)); }
    const overlay=await locked('__overlay__',async()=>{
      try {
        const state=await readState();
        if(state.settings.overlayEnabled===true){
          const created=await hostCall('host.overlay.create',{surface:'pocket',visibilityPolicy:'always'});
          if(created?.ok===false)throw new Error('宿主未能恢复已启用的悬浮窗，请检查浮层授权');
        }else await hostCall('host.overlay.close',{surface:'pocket'});
      }catch(error){logs.push(safeError(error));}
    });
    void overlay;
    return logs.length?{logs}:{started:true};
  },
  'hooks.stop': async () => {
    clearInterval(scheduleTimer); scheduleTimer = null;
    for (const capture of loginCaptures.values()) clearTimeout(capture.timer);
    loginCaptures.clear();
    checkinController.abort();
    await Promise.allSettled([...startedCheckins.values()]);
    await gateway({action:'stop',forceStop:true});
    return {};
  }
};

const uiHandlers = {
  'ui.state': async () => uiPublicState(await readState()),
  'ui.diagnostics': async () => {
    try {
      const state = await readState();
      return {pluginVersion:PLUGIN_VERSION, buildTime:BUILD_TIME, sourceHash:SOURCE_HASH, stateReadable:true, sites:state.sites.length, accounts:state.sites.reduce((total, site) => total + site.accounts.length, 0), gatewayRunning:relay?.status().running === true, dataPath:DATA_FILE};
    } catch (error) {
      return {pluginVersion:PLUGIN_VERSION, buildTime:BUILD_TIME, sourceHash:SOURCE_HASH, stateReadable:false, error:safeError(error), gatewayRunning:relay?.status().running === true, dataPath:DATA_FILE};
    }
  },
  'ui.gateway': gateway,
  'ui.pocket': pocket,
  'ui.overlayToggle': setOverlayEnabled,
  'overlay.message': overlayMessage,
  ...backupHandlers(hostCall, exportBackup, encryptBackup, parseBackup),
  'ui.saveSite': saveSite,
  'ui.updateSiteOptions': updateSiteOptions,
  'ui.deleteSite': removeSite,
  'ui.saveModelKey': saveModelKey,
  'ui.deleteModelKey': deleteModelKey,
  'ui.saveAccount': params => saveAccount(params),
  'ui.captureLogin': captureLogin,
  'ui.saveLogin': saveLogin,
  'ui.cancelLogin': params => {
    const capture = loginCaptures.get(params.captureId);
    if (capture?.saving) throw new Error('正在保存登录态，请等待结果。');
    if (capture) { clearTimeout(capture.timer); loginCaptures.delete(params.captureId); }
    return {cancelled:true};
  },
  'ui.deleteAccount': removeAccount,
  'ui.setSettings': async params => withState(state => {
    const settings = params.settings;
    if (!isRecord(settings)) throw new Error('设置无效');
    if (settings.dailyTime !== undefined && !/^([01]\d|2[0-3]):[0-5]\d$/.test(settings.dailyTime)) throw new Error('签到时间必须为 00:00 至 23:59');
    if (settings.autoCheckin !== undefined) state.settings.autoCheckin = settings.autoCheckin === true;
    if (settings.dailyTime !== undefined) state.settings.dailyTime = settings.dailyTime;
    if (settings.notification !== undefined) state.settings.notification = settings.notification === true;
    if (settings.defaultSiteId !== undefined) {
      if (settings.defaultSiteId && !state.sites.some(site => site.id === settings.defaultSiteId)) throw new Error('找不到默认上游站点');
      state.settings.defaultSiteId = settings.defaultSiteId || '';
    }
    return uiPublicState(state);
  }),
  'ui.saveCredential': async params => {
    const siteId = text(params.siteId, '站点', 80);
    const accountId = text(params.accountId, '账号', 80);
    validateCredential(params.credential);
    const account = findAccount(await readState(), siteId, accountId);
    await saveAccount({siteId, account, credential:params.credential});
    return { saved: true };
  },
  'ui.deleteCredential': async params => {
    const siteId = text(params.siteId, '站点', 80);
    const accountId = text(params.accountId, '账号', 80);
    return locked('site:'+siteId,()=>locked(`${siteId}:${accountId}`,async()=>{
      if (startedCheckins.has(`${siteId}:${accountId}`)) throw new Error('该账号有签到任务正在进行，请完成后再清除凭据');
      const target = await withState(state => {
        const site = findSite(state, siteId);
        const account = findAccount(state, siteId, accountId);
        account.credentialSaved = false;
        account.useLoginTokenForModels = false;
        account.routed = false;
        account.checkedDate = '';
        return {vaultId:vaultId(site, account)};
      });
      await deleteUnreferencedCredential(target.vaultId).catch(error=>hostCall('host.log',{level:'warn',tag:'checkin-gateway',message:`签到凭据清理失败：${safeError(error)}`} ).catch(()=>{}));
      return { deleted: true };
    }));
  },
  'ui.checkin': params => runCheckins({ ...params, notify: params.notify === true }),
  'ui.checkinProgress': async () => checkinProgress ? {...checkinProgress} : {total:0,completed:0,currentSite:'',currentAccount:'',results:0,stopped:false},
  'ui.stopCheckin': async () => {
    if (!checkinProgress) return {stopped:false};
    checkinProgress.stopped = true;
    checkinController.abort();
    return {stopped:true, progress:{...checkinProgress}};
  },
  'ui.refresh': refreshAccounts,
  'ui.models': fetchModels,
  'ui.testModel': testModel,
  'ui.probe': probeSite,
  'ui.openSite': async params => {
    const state = await readState();
    const site = findSite(state, params.siteId);
    const origin = new URL(site.baseUrl).origin;
    if (site.family === 'sub2api' && origin === 'https://openminds.one' && site.loginUrl === `${origin}/`) return {url:`${origin}/claim/`};
    return { url: site.loginUrl };
  },
  'ui.openLogin': async params => {
    const state = await readState();
    return { url:findSite(state,params.siteId).loginUrl };
  },
  'ui.export': exportBackup,
  'ui.exportRequests': exportRequests,
  'ui.import': importBackup,
  'ui.recover': params => importBackup({...params,recovery:true}),
  'ui.clearLedger': async () => withState(state => { state.ledger = []; return uiPublicState(state); })
};

function setHostCallForTests(callback) {
  testHostCall = callback;
}

module.exports = {
  DATA_FILE,
  applyKeyResult,
  routes,
  PLUGIN_VERSION,
  BUILD_TIME,
  SOURCE_HASH,
  today,
  authHeaders,
  configuredQuota,
  decryptBackup,
  encryptBackup,
  emptyState,
  fetchModels,
  exportRequests,
  hookHandlers,
  interpretCheckin,
  normalizeAccount,
  normalizeSameOriginPath,
  normalizeSite,
  namespaceModelRoutes,
  publicState,
  quota,
  requestJson,
  runCheckins,
  setHostCallForTests,
  toolHandlers,
  uiHandlers,
  validateState,
  withState,
  scheduleTick
};
