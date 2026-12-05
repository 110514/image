const configured = document.querySelector('meta[name="studio-api-base"]')?.content.trim() || '/api/v1';
const base = new URL(configured, location.href);
if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
  throw new Error('生图站 API 地址无效。');
}
if (base.protocol === 'http:' && base.origin !== location.origin && !['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)) {
  throw new Error('跨源 API 地址必须使用 HTTPS。');
}
base.pathname = `${base.pathname.replace(/\/+$/, '')}/`;

let csrfToken = '';
let sessionExpired = () => {};

export class ApiError extends Error {
  constructor(message, status = 0, code = '', retryAfterMs = 0) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

export function setSession(token, onExpired) {
  csrfToken = token || '';
  if (onExpired) sessionExpired = onExpired;
}

function endpoint(route) {
  const url = new URL(route.replace(/^\//, ''), base);
  if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) throw new ApiError('API 路径无效。');
  return url;
}

async function request(url, { method = 'GET', body, key, blob = false, signal, session = false } = {}) {
  const headers = { Accept: blob ? 'image/*' : 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (method !== 'GET' && csrfToken) headers['X-CSRF-Token'] = csrfToken;
  if (key) headers['Idempotency-Key'] = key;
  const activeToken = csrfToken;
  let response;
  try {
    response = await fetch(url, {
      method,
      credentials: 'include',
      redirect: 'error',
      cache: 'no-store',
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
  } catch (error) {
    if (error.name === 'AbortError') throw error;
    throw new ApiError('暂时无法连接 API，请稍后重试。');
  }
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    const issue = data?.error;
    if (response.status === 401 && !session && activeToken === csrfToken) sessionExpired();
    const retry = response.headers.get('Retry-After');
    const retryAfterMs = retry ? Math.max(0, Number.isNaN(Number(retry)) ? Date.parse(retry) - Date.now() : Number(retry) * 1000) : 0;
    throw new ApiError(issue?.message || `请求失败（${response.status}）。`, response.status, issue?.code, retryAfterMs);
  }
  if (response.status === 204) return null;
  if (blob) return response.blob();
  try { return await response.json(); } catch { throw new ApiError('API 未返回有效的 JSON，请检查部署地址。', response.status); }
}

export function api(route, options) {
  return request(endpoint(route), options);
}

const imageTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif']);

export async function imageBlob(jobId, slot, { download = false, signal } = {}) {
  const url = endpoint(`/jobs/${encodeURIComponent(jobId)}/images/${encodeURIComponent(slot)}`);
  if (download) url.searchParams.set('download', '1');
  const blob = await request(url, { blob: true, signal });
  if (!imageTypes.has(blob?.type)) throw new ApiError('API 未返回支持的图片格式。');
  return blob;
}

export function uniqueIntent() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = [...bytes].map(value => value.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function storageKey(name) {
  return `iouu-studio:${base.href}:${name}`;
}