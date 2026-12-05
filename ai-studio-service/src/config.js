import path from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('../', import.meta.url));

function origin(value) {
  const parsed = new URL(value);
  if (!['https:', 'http:'].includes(parsed.protocol) || parsed.origin !== value) {
    throw new Error('Configured origins must be bare HTTP(S) origins without a trailing slash.');
  }
  return value;
}

export function loadConfig(env = process.env) {
  const production = env.NODE_ENV === 'production';
  const host = env.AI_STUDIO_HOST || (production ? '0.0.0.0' : '127.0.0.1');
  const port = Number(env.AI_STUDIO_PORT || env.PORT || 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid AI_STUDIO_PORT.');
  if (!production && !['127.0.0.1', '::1', 'localhost'].includes(host)) {
    throw new Error('Local HTTP mode must bind to loopback. Use production mode behind an HTTPS proxy.');
  }
  const password = env.AI_STUDIO_PASSWORD;
  if (typeof password !== 'string' || password.length < 12 || Buffer.byteLength(password) > 1024) {
    throw new Error('Set AI_STUDIO_PASSWORD to a password with at least 12 characters.');
  }
  const encoded = env.AI_STUDIO_MASTER_KEY || '';
  const masterKey = Buffer.from(encoded, 'base64');
  if (masterKey.length !== 32 || masterKey.toString('base64') !== encoded) {
    throw new Error('Set AI_STUDIO_MASTER_KEY to a standard Base64-encoded random 32-byte key.');
  }
  const dataDir = path.resolve(env.AI_STUDIO_DATA_DIR || path.join(homedir(), '.iouu-ai-studio'));
  const publicOrigin = env.AI_STUDIO_PUBLIC_ORIGIN ? origin(env.AI_STUDIO_PUBLIC_ORIGIN) : null;
  const frontendOrigins = (env.AI_STUDIO_FRONTEND_ORIGINS || '').split(',').map(value => value.trim()).filter(Boolean).map(origin);
  if (production && (!publicOrigin?.startsWith('https://') || frontendOrigins.some(value => !value.startsWith('https://')))) {
    throw new Error('Production requires an HTTPS AI_STUDIO_PUBLIC_ORIGIN and HTTPS frontend origins.');
  }
  const redirectHome = env.AI_STUDIO_REDIRECT_HOME === '1';
  const allowedOrigins = new Set(frontendOrigins);
  if (publicOrigin) allowedOrigins.add(publicOrigin);
  if (!production) for (const local of ['127.0.0.1', 'localhost', '[::1]']) allowedOrigins.add(`http://${local}:${port}`);
  const hosts = (value) => (value || '').split(',').map(item => item.trim()).filter(Boolean);
  return {
    host, port, password, masterKey, production, allowedOrigins, redirectHome,
    upstreamHosts: hosts(env.AI_STUDIO_UPSTREAM_HOSTS),
    imageHosts: hosts(env.AI_STUDIO_IMAGE_HOSTS),
    dataDir, databaseFile: path.join(dataDir, 'studio.sqlite'), imageDir: path.join(dataDir, 'images'),
    siteRoot: path.resolve(project, '..'),
    sessionMs: 12 * 60 * 60 * 1000, imageTtlMs: 7 * 24 * 60 * 60 * 1000,
    workerIntervalMs: 1000, leaseMs: 120000, pollAfterMs: 2000,
    promptTimeoutMs: 30000, imageTimeoutMs: 90000, discoveryTimeoutMs: 12000,
    maxImageBytes: 24 * 1024 * 1024,
  };
}
