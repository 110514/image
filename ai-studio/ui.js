import { storageKey, uniqueIntent } from './api.js';

export const $ = (id) => document.getElementById(id);

export function el(tag, className = '', text = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

export function message(id, text = '', error = false) {
  const item = $(id);
  if (item.textContent !== text) item.textContent = text;
  item.hidden = !text;
  item.classList.toggle('error', error);
}

export function badge(node, text, tone = 'neutral') {
  node.className = `pill ${tone}`;
  if (node.textContent !== text) node.textContent = text;
  return node;
}

export function sessionStorageGet(name) {
  try { return sessionStorage.getItem(storageKey(name)); } catch { return null; }
}

export function sessionStorageSet(name, value) {
  try {
    if (value) sessionStorage.setItem(storageKey(name), value);
    else sessionStorage.removeItem(storageKey(name));
  } catch { /* Session storage is optional. */ }
}

const intents = new Map();
const maxIntentAge = 24 * 60 * 60 * 1000;

export async function beginIntent(name, payload) {
  const serialized = JSON.stringify(payload);
  let fingerprint;
  if (crypto.subtle) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(serialized));
    fingerprint = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
  }
  let saved = intents.get(name);
  if (!saved && fingerprint) {
    try { saved = JSON.parse(sessionStorageGet(`intent-${name}`)); } catch { /* Ignore malformed storage. */ }
  }
  if (saved?.key && saved.fingerprint === (fingerprint || serialized) && Date.now() - saved.createdAt < maxIntentAge) return saved.key;
  const next = { fingerprint: fingerprint || serialized, key: uniqueIntent(), createdAt: Date.now() };
  intents.set(name, next);
  if (fingerprint) sessionStorageSet(`intent-${name}`, JSON.stringify(next));
  return next.key;
}

export function clearIntent(name) {
  intents.delete(name);
  sessionStorageSet(`intent-${name}`, null);
}

export function finishRejectedIntent(name, error) {
  // Keep the key when the server could have accepted a request that returned no result.
  if ([400, 403, 404, 422].includes(error.status)) clearIntent(name);
}