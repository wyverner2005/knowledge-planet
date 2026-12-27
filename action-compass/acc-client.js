// 行動羅盤 × ACC 安全 API 客戶端
// 正式環境僅透過 Firebase Authentication ID Token（Authorization: Bearer <idToken>）存取 ACC Worker，
// Worker 端嚴格驗證 Google RS256 簽章、iss、aud、exp 及白名單 UID。前端絕不保存任何管理員或 Agent 金鑰。

import { ACC } from './firebase-config.js';

const params = new URLSearchParams(location.search);
const IS_LOCAL = ['localhost', '127.0.0.1'].includes(location.hostname);

export function getAccBaseUrl() {
  if (IS_LOCAL && params.get('acc')) return params.get('acc').replace(/\/$/, '');
  return ACC.baseUrl.replace(/\/$/, '');
}

export function createAccClient({ getIdToken, onStateChange }) {
  let state = 'idle'; // idle | checking | connected | unauthorized | offline
  let lastError = null;
  let health = null;

  const setConnState = (next, err = null) => {
    state = next;
    lastError = err;
    onStateChange?.({ state, lastError, health, baseUrl: getAccBaseUrl() });
  };

  async function request(method, path, body, opts = {}) {
    const base = getAccBaseUrl();
    const headers = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (!opts.public) {
      const token = await getIdToken(Boolean(opts.forceRefresh));
      if (!token) {
        setConnState('unauthorized', '尚未取得 Firebase 驗證權杖');
        throw new Error('尚未登入 Firebase');
      }
      headers['Authorization'] = `Bearer ${token}`;
    }
    const res = await fetch(`${base}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      cache: 'no-store',
    });
    const text = await res.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = { ok: false, raw: text }; }

    if (res.status === 401 && !opts.public && !opts._retried) {
      // Token 可能剛好過期，強制換發一次 Firebase ID Token 重試
      return request(method, path, body, { ...opts, forceRefresh: true, _retried: true });
    }
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) {
        setConnState('unauthorized', data.message || data.error || `HTTP ${res.status}`);
      }
      throw new Error(data.message || data.error || `HTTP ${res.status}`);
    }
    if (!opts.public && state !== 'connected') setConnState('connected', null);
    return data;
  }

  async function checkConnection() {
    setConnState('checking', null);
    try {
      health = await request('GET', '/v1/health', undefined, { public: true });
      const ov = await request('GET', '/v1/admin/overview');
      setConnState('connected', null);
      return { ok: true, health, overview: ov };
    } catch (e) {
      if (state !== 'unauthorized') setConnState('offline', e.message);
      return { ok: false, error: e.message, health };
    }
  }

  return {
    getState: () => ({ state, lastError, health, baseUrl: getAccBaseUrl(), fallbackDashboardUrl: ACC.fallbackDashboardUrl }),
    checkConnection,
    get: (path) => request('GET', path),
    post: (path, body = {}) => request('POST', path, body),
    patch: (path, body = {}) => request('PATCH', path, body),
    put: (path, body = {}) => request('PUT', path, body),
    del: (path) => request('DELETE', path),
  };
}
