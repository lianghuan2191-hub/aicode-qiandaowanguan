'use strict';

const SECRET_KEY = 'checkin-gateway.webdav.v1';
const MAX_BYTES = 480 * 1024;
const TIMEOUT_MS = 15000;
const SIZE_ERROR = 'WebDAV 备份不能超过 480 KiB';
const CONTROL = /[\x00-\x1f\x7f]/;

class DavError extends Error {}

function destination(input) {
  const url = typeof input?.url === 'string' ? input.url.trim() : '';
  const user = typeof input?.user === 'string' ? input.user.trim() : '';
  const invalid = '请填写完整的 HTTPS .json 文件地址，不含账号、密码、查询或片段';
  if (!/^https:\/\/[^/@]+\//i.test(url) || /[?#\\]/.test(url) || CONTROL.test(url)) throw new DavError(invalid);
  let parsed;
  try { parsed = new URL(url); } catch { throw new DavError(invalid); }
  if (parsed.username || parsed.password || !/\/[^/]+\.json$/i.test(parsed.pathname)) throw new DavError(invalid);
  if (!user || user.includes(':') || CONTROL.test(user)) throw new DavError('WebDAV 用户名无效');
  return { url: parsed.href, user };
}

function validPassword(value) {
  return typeof value === 'string' && value.trim().length > 0 && !CONTROL.test(value);
}

function publicStatus(config) {
  return { url: config?.url ?? '', user: config?.user ?? '', configured: Boolean(config) };
}

function base64(value, length) {
  if (typeof value !== 'string' || !value) return false;
  const bytes = Buffer.from(value, 'base64');
  return (!length || bytes.length === length) && bytes.toString('base64') === value;
}

function validateBackup(text) {
  const invalid = '只能上传加密备份 JSON';
  if (typeof text !== 'string') throw new DavError(invalid);
  if (Buffer.byteLength(text) > MAX_BYTES) throw new DavError(SIZE_ERROR);
  let backup;
  try { backup = JSON.parse(text); } catch { throw new DavError(invalid); }
  const p = backup?.payload;
  if (backup?.format !== 'checkin-gateway-encrypted' || backup.version !== 1 || Object.keys(backup).length !== 3 ||
      p?.version !== 1 || p.algorithm !== 'AES-256-GCM' || p.kdf !== 'PBKDF2-SHA256' || p.iterations !== 250000 ||
      Object.keys(p).length !== 8 || !base64(p.salt, 16) || !base64(p.iv, 12) || !base64(p.tag, 16) || !base64(p.data) ||
      text.replace(/[ \t\r\n]/g, '') !== JSON.stringify(backup)) throw new DavError(invalid);
}

async function readText(response, signal) {
  if (Number(response.headers.get('content-length')) > MAX_BYTES) throw new DavError(SIZE_ERROR);
  if (!response.body) throw new DavError('WebDAV 备份为空');
  const reader = response.body.getReader();
  const cancel = () => reader.cancel().catch(() => {});
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const buffer = Buffer.alloc(MAX_BYTES);
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > MAX_BYTES) throw new DavError(SIZE_ERROR);
      buffer.set(value, size);
      size += value.byteLength;
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size));
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

function createDav(hostCall, fetchImpl = globalThis.fetch) {
  async function secret(method, value) {
    try {
      const params = { key: SECRET_KEY };
      if (method === 'set') params.value = value;
      const result = await hostCall(`host.secrets.${method}`, params);
      if (result?.ok === false) throw new Error();
      return typeof result === 'string' ? result : result?.value;
    } catch {
      throw new DavError('WebDAV 配置存取失败');
    }
  }

  async function load() {
    const value = await secret('get');
    if (!value) return null;
    try {
      const saved = JSON.parse(value);
      if (!validPassword(saved.password)) throw new Error();
      return { ...destination(saved), password: saved.password };
    } catch {
      throw new DavError('WebDAV 配置无效，请重新填写');
    }
  }

  async function save(input) {
    const { url, user } = destination(input);
    const { password } = input;
    if (password === undefined || password === '') {
      const saved = await load();
      if (saved?.url === url && saved.user === user) return publicStatus(saved);
      throw new DavError('首次配置或更改地址、用户时请填写 WebDAV 应用密码');
    }
    if (!validPassword(password)) throw new DavError('WebDAV 应用密码无效');
    const value = JSON.stringify({ url, user, password });
    if (Buffer.byteLength(value) > 65536) throw new DavError('WebDAV 配置超过 64 KiB');
    await secret('set', value);
    return publicStatus({ url, user });
  }

  async function request(method, body, options = {}) {
    const config = await load();
    if (!config) throw new DavError('请先配置 WebDAV');
    const { url, user, password } = config;
    const headers = { Authorization: 'Basic ' + Buffer.from(`${user}:${password}`).toString('base64') };
    if (method === 'PUT') headers['Content-Type'] = 'application/json; charset=utf-8';
    const controller = new AbortController();
    const { signal } = controller;
    async function transfer() {
      const response = await fetchImpl(url, { method, headers, body, signal, redirect: 'error', cache: 'no-store' });
      try {
        signal.throwIfAborted();
        const { status } = response;
        if (!Number.isInteger(status) || status < 100 || status > 599 || response.redirected) throw new DavError('WebDAV 响应无效');
        if (status < 200 || status >= 300 || (status === 405 && method !== 'HEAD')) throw new DavError(`WebDAV 请求失败（HTTP ${status}）`);
        if (options.testOnly) return {ok:true};
        if (method === 'GET') return await readText(response, signal);
        return { ok: true };
      } finally {
        response.body?.cancel().catch(() => {});
      }
    }
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new DavError('WebDAV 请求超时'));
        controller.abort();
      }, TIMEOUT_MS);
    });
    try {
      return await Promise.race([transfer(), timeout]);
    } catch (error) {
      if (error instanceof DavError) throw error;
      throw new DavError('WebDAV 请求失败，请检查连接和文件地址');
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    status: async () => publicStatus(await load()),
    save,
    clear: async () => {
      await secret('delete');
      return publicStatus(null);
    },
    test: async () => {
      try { return await request('HEAD'); }
      catch (error) {
        if (!(error instanceof DavError) || !/HTTP (?:400|404|405|501)/.test(error.message)) throw error;
        return request('GET', undefined, {testOnly:true});
      }
    },
    upload: async text => {
      validateBackup(text);
      return request('PUT', text);
    },
    download: async () => request('GET')
  };
}

module.exports = { createDav, validateBackup };
