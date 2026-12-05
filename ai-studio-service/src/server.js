import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { realpathSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { HttpError, publicError } from './errors.js';
import { createUrlPolicy, createTransport } from './url-policy.js';
import { createOpenAIAdapter } from './openai-compatible.js';
import { digest, makeId, openStorage } from './storage.js';
import { createProviders } from './providers.js';
import { createJobs } from './jobs.js';
import { createWorker } from './worker.js';

const apiRoot = '/api/v1';
const assetPaths = new Map([
  ['/', 'index.html'], ['/index.html', 'index.html'],
  ['/assets/style.css', 'assets/style.css'], ['/assets/site-data.js', 'assets/site-data.js'], ['/assets/main.js', 'assets/main.js'],
  ['/assets/theme.js', 'assets/theme.js'], ['/assets/admin.js', 'assets/admin.js'], ['/assets/admin.css', 'assets/admin.css'],
  ['/admin.html', 'admin.html'], ['/data/site.json', 'data/site.json'],
  ['/ai-studio/', 'ai-studio/index.html'], ['/ai-studio/index.html', 'ai-studio/index.html'],
  ['/ai-studio/studio.css', 'ai-studio/studio.css'], ['/ai-studio/app.js', 'ai-studio/app.js'], ['/ai-studio/api.js', 'ai-studio/api.js'],
  ['/ai-studio/theme.js', 'ai-studio/theme.js'], ['/ai-studio/jobs.js', 'ai-studio/jobs.js'], ['/ai-studio/ui.js', 'ai-studio/ui.js'],
]);
const mimeTypes = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
};
const corsMethods = 'GET, HEAD, POST, PUT, DELETE, OPTIONS';
const corsHeaders = 'Content-Type, X-CSRF-Token, Idempotency-Key';
const notFound = () => new HttpError(404, 'NOT_FOUND', '没有找到此页面或接口。');

function sendJson(res, status, value) {
  const body = Buffer.from(JSON.stringify(value));
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length });
  res.end(body);
}

function isWrite(method) { return ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method); }

async function jsonBody(req) {
  if ((req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new HttpError(415, 'JSON_REQUIRED', '请求须使用 application/json。');
  }
  const maxBytes = 64 * 1024;
  if (Number(req.headers['content-length']) > maxBytes) {
    req.resume();
    throw new HttpError(413, 'REQUEST_TOO_LARGE', '请求内容超出大小限制。');
  }
  const chunks = [];
  let length = 0;
  // Avoid destroying the socket when a chunked body exceeds the limit, so the 413 can be sent.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > maxBytes) {
      req.resume();
      throw new HttpError(413, 'REQUEST_TOO_LARGE', '请求内容超出大小限制。');
    }
    chunks.push(chunk);
  }
  let value;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); } catch { /* Handled below. */ }
  if (!value || Array.isArray(value) || typeof value !== 'object') throw new HttpError(400, 'INVALID_JSON', '请求须为有效的 JSON 对象。');
  return value;
}

function equalSecret(actual, expected) {
  return typeof actual === 'string' && timingSafeEqual(Buffer.from(digest(actual), 'hex'), Buffer.from(digest(expected), 'hex'));
}

function sessions({ config, store, clock }) {
  const name = config.production ? '__Host-iouu-ai' : 'iouu-ai-local';
  const password = config.password;
  let failed = 0;
  let resetsAt = 0;
  function read(req) {
    const cookies = (req.headers.cookie ?? '').split(';').map(part => part.trim());
    const token = cookies.find(part => part.startsWith(`${name}=`))?.slice(name.length + 1);
    if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    return store.get('SELECT * FROM sessions WHERE token_hash=? AND expires_at>?', digest(token), clock());
  }
  function cookie(token, maxAge) {
    return `${name}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${config.production ? '; Secure' : ''}`;
  }
  return {
    login(req, res, body) {
      const now = clock();
      if (now >= resetsAt) { failed = 0; resetsAt = now + 15 * 60 * 1000; }
      if (failed >= 20) throw new HttpError(429, 'LOGIN_RATE_LIMITED', '登录尝试过多，请稍后重试。', { retryAfter: Math.ceil((resetsAt - now) / 1000) });
      if (typeof body.password !== 'string' || Buffer.byteLength(body.password) > 1024 || !equalSecret(body.password, password)) {
        failed++;
        throw new HttpError(401, 'INVALID_PASSWORD', '登录密码不正确。');
      }
      failed = 0;
      const previous = read(req);
      const token = randomBytes(32).toString('base64url');
      const csrf = randomBytes(32).toString('base64url');
      store.transaction(() => {
        if (previous) store.run('DELETE FROM sessions WHERE token_hash=?', previous.token_hash);
        store.run('INSERT INTO sessions(token_hash,csrf,expires_at) VALUES(?,?,?)', digest(token), csrf, now + config.sessionMs);
      });
      res.setHeader('Set-Cookie', cookie(token, Math.floor(config.sessionMs / 1000)));
      return { csrfToken: csrf };
    },
    authenticate(req) {
      const session = read(req);
      if (!session) throw new HttpError(401, 'AUTH_REQUIRED', '请先登录 AI 生图工作台。');
      if (isWrite(req.method) && !equalSecret(req.headers['x-csrf-token'], session.csrf)) {
        throw new HttpError(403, 'CSRF_INVALID', '安全令牌已失效，请刷新后重试。');
      }
      return session;
    },
    logout(session, res) {
      store.run('DELETE FROM sessions WHERE token_hash=?', session.token_hash);
      res.setHeader('Set-Cookie', cookie('', 0));
    },
  };
}

function staticRoute(req, res, url, { siteRoot, redirectHome }) {
  if (!['GET', 'HEAD'].includes(req.method)) throw notFound();
  if (redirectHome && url.pathname === '/') {
    res.writeHead(302, { Location: '/ai-studio/', 'Cache-Control': 'no-store' }).end();
    return;
  }
  if (url.pathname === '/ai-studio') {
    res.writeHead(308, { Location: '/ai-studio/' }).end();
    return;
  }
  const file = assetPaths.get(url.pathname);
  if (!file) throw notFound();
  let bytes;
  try {
    const site = realpathSync(siteRoot);
    const expected = path.join(site, file);
    const actual = realpathSync(expected);
    if (actual !== expected) throw notFound();
    bytes = readFileSync(actual);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'EISDIR' || error.code === 'ENOTDIR') throw notFound();
    throw error;
  }
  res.writeHead(200, {
    'Content-Type': mimeTypes[path.extname(file)], 'Content-Length': bytes.length,
    'Cache-Control': 'no-cache',
    'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
  });
  res.end(req.method === 'HEAD' ? undefined : bytes);
}

function imageRoute(res, result, jobId, number, download) {
  const extension = result.mime === 'image/jpeg' ? 'jpg' : result.mime.split('/')[1];
  res.writeHead(200, {
    'Content-Type': result.mime, 'Content-Length': result.bytes.length,
    'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename="${jobId}-${number}.${extension}"`,
  });
  res.end(result.bytes);
}

export function createApp({ config = loadConfig(), adapter, fetch, lookup, request, clock = Date.now, startWorker = true } = {}) {
  const policy = createUrlPolicy({ upstreamHosts: config.upstreamHosts, imageHosts: config.imageHosts, lookup });
  const upstream = adapter ?? createOpenAIAdapter({ transport: createTransport({ policy, request, fetch }), config });
  const store = openStorage(config);
  const auth = sessions({ config, store, clock });
  const providers = createProviders({ store, policy, adapter: upstream, config, clock });
  const worker = createWorker({ store, adapter: upstream, config, clock, enabled: startWorker });
  const jobs = createJobs({ store, providers, config, clock, kick: worker.kick });

  async function handler(req, res) {
    const requestId = makeId('req');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Request-Id', requestId);
    try {
      const rawPath = req.url?.split('?')[0];
      if (!rawPath?.startsWith('/') || rawPath.startsWith('//') || /[\\%#]/.test(rawPath) || rawPath.split('/').some(part => part === '.' || part === '..')) throw notFound();
      const url = new URL(req.url, 'http://server.invalid');
      if (!url.pathname.startsWith(`${apiRoot}/`)) return staticRoute(req, res, url, config);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Vary', 'Origin');
      const origin = req.headers.origin;
      if (origin && config.allowedOrigins.has(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition, Location, Retry-After, X-Request-Id');
      } else if (origin || isWrite(req.method) || req.method === 'OPTIONS') {
        throw new HttpError(403, 'ORIGIN_DENIED', '请求来源不在允许列表中。');
      }
      if (req.method === 'OPTIONS') {
        res.setHeader('Access-Control-Allow-Headers', corsHeaders);
        res.setHeader('Access-Control-Allow-Methods', corsMethods);
        res.setHeader('Access-Control-Max-Age', '600');
        res.writeHead(204).end();
        return;
      }
      const target = url.pathname.slice(apiRoot.length);
      const action = `${req.method} ${target}`;
      if (action === 'POST /session') return sendJson(res, 200, auth.login(req, res, await jsonBody(req)));
      const session = auth.authenticate(req);
      switch (action) {
        case 'GET /session': return sendJson(res, 200, { csrfToken: session.csrf });
        case 'DELETE /session': auth.logout(session, res); return res.writeHead(204).end();
        case 'GET /provider': return sendJson(res, 200, providers.publicProvider());
        case 'PUT /provider': return sendJson(res, 200, providers.putProvider(await jsonBody(req)));
        case 'POST /provider/discover': return sendJson(res, 200, await providers.discover(await jsonBody(req)));
        case 'POST /provider/check-model': return sendJson(res, 200, await providers.checkModel(await jsonBody(req), req.headers['idempotency-key']));
        case 'PUT /provider/default-models': return sendJson(res, 200, providers.defaults(await jsonBody(req)));
        case 'POST /prompts/optimize': return sendJson(res, 200, await providers.optimize(await jsonBody(req)));
        case 'GET /jobs': return sendJson(res, 200, jobs.list(url.searchParams));
        case 'POST /jobs': return accepted(res, jobs.submit(await jsonBody(req), req.headers['idempotency-key']));
      }
      const match = /^\/jobs\/(job_[a-f0-9]{32})(?:\/(retry|images\/([1-4])))?$/.exec(target);
      if (!match) throw notFound();
      const [, id, endpoint, number] = match;
      if (req.method === 'GET' && !endpoint) return sendJson(res, 200, jobs.detail(id));
      if (req.method === 'GET' && number) return imageRoute(res, jobs.image(id, Number(number)), id, number, url.searchParams.get('download') === '1');
      if (req.method === 'POST' && endpoint === 'retry') return accepted(res, jobs.retry(id, await jsonBody(req), req.headers['idempotency-key']));
      throw notFound();
    } catch (error) {
      if (res.destroyed || res.writableEnded) return;
      const { status, retryAfter, body } = publicError(error, requestId);
      if (status === 500) config.logger?.error(`AI Studio internal error (${requestId}).`);
      if (retryAfter != null) res.setHeader('Retry-After', String(retryAfter));
      sendJson(res, status, body);
    }
  }
  function accepted(res, result) {
    res.setHeader('Location', `${apiRoot}/jobs/${result.jobId}`);
    sendJson(res, 202, result);
  }
  const server = createServer(handler);
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  let shutdown;
  return {
    server, handler, worker,
    close() {
      shutdown ??= (async () => {
        const http = new Promise((resolve, reject) => {
          server.close(error => error && error.code !== 'ERR_SERVER_NOT_RUNNING' ? reject(error) : resolve());
        });
        const results = await Promise.allSettled([worker.close(), http]);
        store.close();
        const failed = results.find(result => result.status === 'rejected');
        if (failed) throw failed.reason;
      })();
      return shutdown;
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const config = { ...loadConfig(), logger: console };
    const app = createApp({ config });
    app.server.on('error', () => {
      console.error('AI Studio HTTP listener could not start.');
      app.close().finally(() => { process.exitCode = 1; });
    });
    app.server.listen(config.port, config.host, () => console.log(`AI Studio listening on ${config.host}:${config.port}.`));
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => app.close().catch(() => { process.exitCode = 1; }));
  } catch (error) {
    console.error(`AI Studio startup failed: ${error.message}`);
    process.exitCode = 1;
  }
}
