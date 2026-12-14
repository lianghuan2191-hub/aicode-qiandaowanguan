'use strict';

function loginScript(origin) {
  return `(${collectLogin.toString()})(${JSON.stringify(origin)})`;
}

function collectLogin(expectedOrigin) {
  if (location.origin !== expectedOrigin) return JSON.stringify({origin:location.origin,candidates:[]});
  const candidates = [];
  const userIds = new Set();
  const accessKeys = ['access_token','accessToken','auth_token','authToken','token','jwt'];
  const refreshKeys = ['refresh_token','refreshToken'];
  const containers = ['user','auth','auth-storage','authStore','auth_store','session','session-storage','user-storage'];
  const clean = value => typeof value === 'string' && value.length <= 12000 && !/[\r\n\x00]/.test(value) ? value.trim() : '';
  const decode = value => { try { return JSON.parse(value); } catch { return value; } };
  const field = (value, keys) => keys.map(key => clean(value?.[key])).find(Boolean) || '';
  const id = value => value && typeof value === 'object' && ['string','number'].includes(typeof value.id) ? String(value.id).slice(0,120) : '';
  const add = (accessToken, refreshToken, userId, source) => {
    accessToken = clean(accessToken).replace(/^Bearer\s+/i,'');
    if (!accessToken || /^sk-/i.test(accessToken) || !/^[\x21-\x7e]+$/.test(accessToken)) return;
    const existing = candidates.find(item => item.authType === 'bearer' && item.accessToken === accessToken);
    if (existing) {
      if (!existing.refreshToken && clean(refreshToken)) { existing.refreshToken = clean(refreshToken); existing.source = source; }
      if (!existing.userId && userId) existing.userId = userId;
      return;
    }
    if (candidates.length >= 8) return;
    candidates.push({authType:'bearer',accessToken,refreshToken:clean(refreshToken),userId,source});
  };
  for (const storageName of ['sessionStorage','localStorage']) {
    let storage;
    try { storage = window[storageName]; } catch { continue; }
    const get = key => { try { const value = storage.getItem(key); return value && value.length <= 24000 ? decode(value) : null; } catch { return null; } };
    const user = get('user');
    const userId = id(user) || id(user?.user);
    if (userId) userIds.add(userId);
    const refresh = refreshKeys.map(key => clean(get(key))).find(Boolean) || '';
    for (const key of accessKeys) add(get(key),refresh,userId,storageName);
    const visit = (value, depth) => {
      if (!value || typeof value !== 'object' || Array.isArray(value) || depth > 3) return;
      add(field(value,accessKeys),field(value,refreshKeys),id(value.user) || userId,storageName);
      for (const key of ['state','auth','data','user','session']) visit(value[key],depth+1);
    };
    for (const key of containers) visit(get(key),0);
  }
  let cookie = '';
  try { cookie = document.cookie || ''; } catch {}
  if (cookie && cookie.length <= 16000 && !/[\r\n\x00]/.test(cookie)) candidates.push({authType:'cookie',cookie,source:'Cookie',userId:userIds.size === 1 ? [...userIds][0] : ''});
  return JSON.stringify({origin:location.origin,candidates});
}

function browserData(result) {
  if (result?.status !== 'success' || result.dataTruncated) {
    const code = result?.code;
    if (['TOOL_USER_REJECTED','TOOL_DENIED'].includes(code)) throw new Error('浏览器操作未获授权，未保存登录态。');
    if (['BROWSER_WORKSPACE_CHANGED','TOOL_CONTEXT_CHANGED','SESSION_FORBIDDEN'].includes(code)) throw new Error('工作区已变化，请在当前工作区重新打开登录态导入。');
    throw new Error('浏览器操作未完成，请检查授权或重新打开内置浏览器。');
  }
  const data = result.data;
  if (!data || data.ok !== true) throw new Error('浏览器无法读取页面，请确认标签页仍然打开。');
  return data;
}

function loginTimeLeft(deadline) {
  const remaining = deadline - Date.now();
  if (remaining < 1000) throw Object.assign(new Error('登录态操作已超时，请重新抓取并及时完成浏览器授权。'),{code:'LOGIN_TIMEOUT'});
  return remaining;
}

async function withinLoginBudget(operation, deadline) {
  const remaining = loginTimeLeft(deadline);
  let timer;
  try {
    return await Promise.race([Promise.resolve().then(operation),new Promise((resolve,reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error('登录态操作已超时，请重新抓取并及时完成浏览器授权。'),{code:'LOGIN_TIMEOUT'})),remaining);
    })]);
  } finally { clearTimeout(timer); }
}

async function readBrowserLogin(hostCall, site, sessionId, deadline) {
  if (typeof sessionId !== 'string' || !/^plugin:lianghuan2191-hub\.checkin-gateway:capture-[a-zA-Z0-9-]{1,100}$/.test(sessionId)) throw new Error('登录态导入会话无效，请重新打开。');
  const listed = await withinLoginBudget(() => hostCall('host.tools.list',{includeSchema:true}),deadline);
  const browser = listed?.tools?.find(tool => tool.type === 'builtin' && /browser/i.test(tool.name) &&
    ['listTabs','evaluate'].every(action => tool.inputSchema?.properties?.action?.enum?.includes(action)));
  if (!browser) throw new Error('当前宿主不支持浏览器登录态读取，请更新 AiCode 或使用手动授权。');
  const execute = async arguments_ => browserData(await withinLoginBudget(() => hostCall('host.tools.execute',{
    name:browser.name,arguments:arguments_,sessionId,timeoutMs:Math.min(45000,loginTimeLeft(deadline))
  }),deadline));
  const origin = new URL(site.baseUrl).origin;
  const tabsData = await execute({action:'listTabs'});
  const detail = tabsData.detail;
  if (!Array.isArray(detail?.tabs)) throw new Error('浏览器未返回标签列表，请先在内置浏览器登录。');
  const matching = detail.tabs.filter(tab => {
    if (typeof tab.id !== 'string' || !tab.id) return false;
    try { const url = new URL(tab.url); return url.origin === origin && !url.username && !url.password; } catch { return false; }
  });
  const selected = matching.find(tab => tab.id === detail.activeTabId || tab.active === true) || (matching.length === 1 ? matching[0] : null);
  if (!selected) throw new Error('请在内置浏览器选中此站点的登录页面；不会读取其他站点或猜测多个标签页。');
  const evaluated = await execute({action:'evaluate',tabId:selected.id,script:loginScript(origin)});
  let captured = evaluated.detail?.value;
  if (typeof captured === 'string') {
    if (captured.length > 200000) throw new Error('登录态返回内容过大，未导入。');
    try { captured = JSON.parse(captured); } catch { captured = null; }
  }
  if (captured?.origin !== origin) throw new Error('页面已切换到其他站点，未读取或保存登录态。');
  if (!Array.isArray(captured.candidates) || captured.candidates.length > 9) throw new Error('浏览器登录态格式无效。');
  const candidates = [];
  for (const item of captured.candidates) {
    if (!item || !['bearer','cookie'].includes(item.authType)) continue;
    const access = item.authType === 'cookie' ? item.cookie : item.accessToken;
    const refresh = item.authType === 'bearer' ? item.refreshToken || '' : '';
    if (typeof access !== 'string' || !access.trim() || access.length > 16000 || /[\r\n\x00]/.test(access) || typeof refresh !== 'string' || refresh.length > 12000 || /[\r\n\x00]/.test(refresh)) continue;
    if (item.authType === 'bearer' && (/^sk-/i.test(access) || !/^[\x21-\x7e]+$/.test(access))) continue;
    const credential = refresh ? JSON.stringify({accessToken:access,refreshToken:refresh}) : access;
    candidates.push({authType:item.authType,credential,userId:typeof item.userId === 'string' ? item.userId.slice(0,120) : '',
      source:['localStorage','sessionStorage','Cookie'].includes(item.source) ? item.source : '网页登录态'});
  }
  if (!candidates.length) throw new Error('未找到可读取的登录态。请先登录；仅使用 HttpOnly Cookie 或特殊存储的站点暂不支持，请使用手动授权或网页签到。');
  return candidates;
}

module.exports = {readBrowserLogin,loginScript,loginTimeLeft,withinLoginBudget};
