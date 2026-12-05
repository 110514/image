import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/server.js';
import { openStorage } from '../src/storage.js';
import { UpstreamError } from '../src/errors.js';

const origin = 'http://127.0.0.1:8787';
const password = 'mock-password-long';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aVVUAAAAASUVORK5CYII=', 'base64');
const validImage = { bytes: png, outputFormat: 'base64' };
const siteRoot = fileURLToPath(new URL('../../', import.meta.url));
const apiKey = 'test-secret-do-not-publish';

function fixture(t, options = {}) {
  const dir = mkdtempSync(path.join(siteRoot, 'ai-studio-service', 'test', '.studio-'));
  const config = {
    ...loadConfig({ AI_STUDIO_DATA_DIR: dir, AI_STUDIO_PASSWORD: password,
      AI_STUDIO_UPSTREAM_HOSTS: 'api.mock.example', AI_STUDIO_MASTER_KEY: Buffer.alloc(32, 7).toString('base64') }),
    siteRoot, ...options.config,
  };
  const apps = [];
  let time = Date.now();
  const advance = ms => { time += ms; };
  t.after(async () => {
    for (const app of apps.reverse()) await app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const adapter = {
    listModels: async () => [{ id: 'my-text' }, { id: 'my-image', advertisedSizes: ['1024x1024'] }],
    optimizePrompt: async (_, { input }) => ({ prompt: `构图：${input}`, notes: [] }),
    generateImage: async () => { advance(3000); return validImage; },
    ...options.adapter,
  };
  async function open() {
    const app = createApp({ config, adapter, clock: () => time, startWorker: false });
    apps.push(app);
    app.server.listen(0, '127.0.0.1');
    await once(app.server, 'listening');
    const base = `http://127.0.0.1:${app.server.address().port}`;
    function session() {
      let cookie, csrf;
      function call(route, { method = 'GET', body, key, withOrigin = origin, withCsrf = csrf, withCookie = cookie } = {}) {
        const headers = {};
        if (withOrigin) headers.Origin = withOrigin;
        if (withCsrf) headers['X-CSRF-Token'] = withCsrf;
        if (withCookie) headers.Cookie = withCookie;
        if (key) headers['Idempotency-Key'] = key;
        if (body !== undefined) headers['Content-Type'] = 'application/json';
        return fetch(`${base}${route}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
      }
      async function json(route, opts, status = 200) {
        const response = await call(`/api/v1${route}`, opts);
        assert.equal(response.status, status, await response.clone().text());
        return response.json();
      }
      async function login() {
        const response = await call('/api/v1/session', { method: 'POST', body: { password } });
        assert.equal(response.status, 200);
        const header = response.headers.get('set-cookie');
        assert.match(header, /HttpOnly; SameSite=Lax/);
        cookie = header.split(';')[0];
        ({ csrfToken: csrf } = await response.json());
        return csrf;
      }
      return { call, json, login };
    }
    return { ...app, api: session(), base };
  }
  return { open, config, advance, dir, clock: () => time };
}

async function ready(api) {
  await api.login();
  const { providerRevision } = await api.json('/provider', {
    method: 'PUT', body: { adapter: 'openai-compatible', expectedRevision: null, baseUrl: 'https://api.mock.example/v1/', apiKey },
  });
  const discovered = await api.json('/provider/discover', { method: 'POST', body: { providerRevision } });
  assert.equal(discovered.discoveryStatus, 'available');
  assert.equal(discovered.models.find(model => model.id === 'my-image').imageGeneration, 'unknown');
  await api.json('/provider/check-model', { method: 'POST', body: { providerRevision, modelId: 'my-text', purpose: 'prompt_optimization' } });
  const probe = { providerRevision, modelId: 'manual-image', purpose: 'image_generation', size: '1024x1024', confirmPaidProbe: true };
  const outcome = await api.json('/provider/check-model', { method: 'POST', key: 'idempotent-probe', body: probe });
  assert.equal(outcome.model.source, 'manual');
  assert.deepEqual(await api.json('/provider/check-model', { method: 'POST', key: 'idempotent-probe', body: probe }), outcome);
  const latest = await api.json('/provider/discover', { method: 'POST', body: { providerRevision } });
  assert.equal(latest.models.find(model => model.id === 'manual-image').imageGeneration, 'supported');
  const saved = await api.json('/provider/default-models', { method: 'PUT', body: { providerRevision, promptModelId: 'my-text', imageModelId: 'manual-image' } });
  assert.equal(saved.imageModelId, 'manual-image');
  return { providerRevision, modelId: 'manual-image', prompt: '山湖木屋', count: 3, size: '1024x1024' };
}

test('dedicated domain can open the studio from its root', async t => {
  const { api } = await fixture(t, { config: { redirectHome: true } }).open();
  const home = await api.call('/');
  assert.equal(home.status, 302);
  assert.equal(home.headers.get('location'), '/ai-studio/');
  const studio = await api.call('/ai-studio/');
  assert.equal(studio.status, 200);
  assert.match(await studio.text(), /href="https:\/\/iouu\.cc\/"[^>]*>个人导航/);
});

test('authentication, CSRF, explicit static allowlist, workflow, partial failure and downloads', async t => {
  let generated = 0;
  const store = fixture(t, { adapter: { generateImage: async (_, { prompt }) => {
    if (prompt === '山湖木屋' && ++generated === 2) throw new UpstreamError('IMAGE_UNAVAILABLE', '服务商未返回有效图片。', { retryable: true });
    return validImage;
  } } });
  const { api, worker } = await store.open();
  assert.equal((await api.call('/')).status, 200);
  for (const endpoint of ['/README.md', '/.git/config', '/ai-studio-service/package.json', '/assets/%2e%2e/README.md', '/assets/not-on-allowlist.js']) {
    assert.equal((await api.call(endpoint)).status, 404, endpoint);
  }
  assert.equal((await api.call('/ai-studio')).headers.get('location'), '/ai-studio/');
  assert.equal((await api.call('/api/v1/provider')).status, 401);
  assert.equal((await api.call('/api/v1/session', { method: 'POST', body: { password }, withOrigin: 'https://foreign.example' })).status, 403);
  const csrf = await api.login();
  assert.deepEqual(await api.json('/session'), { csrfToken: csrf });
  assert.deepEqual(await api.json('/provider'), { provider: null });
  assert.equal((await api.call('/api/v1/provider', { method: 'PUT', body: {}, withCsrf: null })).status, 403);
  assert.equal((await api.call('/api/v1/provider', { method: 'PUT', body: {}, withOrigin: 'https://foreign.example' })).status, 403);
  const body = await ready(api);
  const provider = await api.json('/provider');
  assert.equal(provider.baseUrl, 'https://api.mock.example/v1');
  assert.ok(!JSON.stringify(provider).includes(apiKey));
  assert.ok(!readFileSync(`${store.config.databaseFile}-wal`).includes(apiKey));
  assert.deepEqual(await api.json('/prompts/optimize', { method: 'POST', body: { ...body, modelId: 'my-text', input: '山湖木屋' } }), { prompt: '构图：山湖木屋', notes: [] });
  const submit = key => api.json('/jobs', { method: 'POST', key, body }, 202);
  const job = await submit('job-submit-one');
  assert.equal((await submit('job-submit-one')).jobId, job.jobId);
  assert.equal((await api.json('/jobs', { method: 'POST', key: 'job-submit-one', body: { ...body, count: 1 } }, 409)).error.code, 'IDEMPOTENCY_CONFLICT');
  assert.equal((await api.json(`/jobs/${job.jobId}`)).estimatedRemainingSeconds, null);
  await worker.tick();
  const detail = await api.json(`/jobs/${job.jobId}`);
  assert.equal(detail.status, 'partial_failed');
  assert.deepEqual(detail.images.map(image => image.status), ['succeeded','failed','succeeded']);
  const download = await api.call(`${detail.images[0].imagePath}?download=1`);
  assert.equal(download.headers.get('content-type'), 'image/png');
  assert.match(download.headers.get('content-disposition'), /^attachment/);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), png);
  assert.equal((await api.call(detail.images[0].imagePath, { withCookie: null })).status, 401);
  const retry = await api.json(`/jobs/${job.jobId}/retry`, { method: 'POST', key: 'retry-slot-two', body: { slots: [2] } }, 202);
  assert.equal((await api.json(`/jobs/${job.jobId}/retry`, { method: 'POST', key: 'retry-slot-twice', body: { slots: [2] } }, 409)).error.code, 'RETRY_IN_PROGRESS');
  await worker.tick();
  assert.equal((await api.json(`/jobs/${retry.jobId}`)).status, 'succeeded');
  assert.equal((await api.json(`/jobs/${job.jobId}`)).status, 'partial_failed');
  const page = await api.json('/jobs?limit=1');
  assert.equal(page.jobs[0].jobId, retry.jobId);
  assert.equal((await api.json(`/jobs?limit=1&cursor=${page.nextCursor}`)).jobs[0].jobId, job.jobId);
  assert.equal((await api.call('/api/v1/session', { method: 'DELETE' })).status, 204);
  assert.equal((await api.call('/api/v1/session')).status, 401);
});

test('queue and credentials survive restart, estimate uses persisted samples, expiry returns 410', async t => {
  const store = fixture(t, { config: { imageTtlMs: 20000 } });
  const first = await store.open();
  const body = await ready(first.api);
  const submit = (api, key) => api.json('/jobs', { method: 'POST', key, body }, 202);
  const queued = await submit(first.api, 'durable-queue-key');
  await first.close();
  const second = await store.open();
  await second.api.login();
  assert.equal((await second.api.json(`/jobs/${queued.jobId}`)).status, 'queued');
  await second.worker.tick();
  const complete = await second.api.json(`/jobs/${queued.jobId}`);
  assert.equal(complete.status, 'succeeded');
  const upcoming = await submit(second.api, 'estimate-test-job');
  assert.deepEqual((await second.api.json(`/jobs/${upcoming.jobId}`)).estimatedRemainingSeconds, { low: 9, high: 9 });
  store.advance(25000);
  assert.equal((await second.api.call(complete.images[0].imagePath)).status, 410);
  await second.worker.tick();
});

test('lease recovery never repeats an uncertain request and recovers a committed image', async t => {
  const store = fixture(t);
  const first = await store.open();
  const body = await ready(first.api);
  const queued = await first.api.json('/jobs', { method: 'POST', key: 'lease-recovery-job', body }, 202);
  await first.close();
  const database = openStorage(store.config);
  database.run("UPDATE jobs SET status='running' WHERE id=?", queued.jobId);
  database.run("UPDATE slots SET status='running',started_at=?,lease_until=?,attempts=1 WHERE job_id=? AND number IN (1,2)", store.clock()-5000, store.clock()-1000, queued.jobId);
  mkdirSync(store.config.imageDir, { recursive: true });
  writeFileSync(path.join(store.config.imageDir, `${queued.jobId}-2.image`), png);
  database.close();
  const second = await store.open();
  await second.api.login();
  await second.worker.tick();
  const detail = await second.api.json(`/jobs/${queued.jobId}`);
  assert.equal(detail.status, 'partial_failed');
  assert.equal(detail.images[0].error.code, 'UPSTREAM_OUTCOME_UNKNOWN');
  assert.equal(detail.images[0].error.retryable, false);
  assert.equal(detail.images[1].status, 'succeeded');
  assert.equal(detail.images[2].status, 'succeeded');
});

test('explicit upstream authentication failure ends queued work for that revision', async t => {
  let calls = 0;
  const store = fixture(t, { adapter: { generateImage: async (_, { prompt }) => {
    if (prompt === '山湖木屋') {
      calls++;
      throw new UpstreamError('UPSTREAM_AUTH_FAILED', '服务商拒绝了凭据或访问权限。', { status: 422 });
    }
    return validImage;
  } } });
  const { api, worker } = await store.open();
  const body = await ready(api);
  const one = await api.json('/jobs', { method: 'POST', key: 'auth-fail-queue-1', body }, 202);
  const two = await api.json('/jobs', { method: 'POST', key: 'auth-fail-queue-2', body }, 202);
  await worker.tick();
  assert.equal((await api.json(`/jobs/${one.jobId}`)).failed, 3);
  assert.equal((await api.json(`/jobs/${two.jobId}`)).failed, 3);
  assert.equal(calls, 1);
});

test('safe provider rate-limit retries wait for Retry-After and preserve FIFO', async t => {
  const attempts = [];
  const store = fixture(t, { adapter: { generateImage: async (_, { prompt }) => {
    if (!prompt.startsWith('限流')) return validImage;
    attempts.push(prompt);
    if (attempts.length === 1) throw new UpstreamError('UPSTREAM_RATE_LIMITED', '服务商限流。', {
      status: 429, safeToRetry: true, retryable: true, retryAfter: 6,
    });
    return validImage;
  } } });
  const { api, worker } = await store.open();
  const body = await ready(api);
  const first = await api.json('/jobs', { method: 'POST', key: 'rate-queue-first', body: { ...body, prompt: '限流第一张', count: 1 } }, 202);
  const second = await api.json('/jobs', { method: 'POST', key: 'rate-queue-second', body: { ...body, prompt: '限流第二张', count: 1 } }, 202);
  await worker.tick();
  const waiting = await api.json(`/jobs/${first.jobId}`);
  assert.equal(waiting.images[0].status, 'queued');
  assert.ok(waiting.images[0].availableAt);
  assert.equal((await api.json(`/jobs/${second.jobId}`)).queueAhead, 1);
  store.advance(5900);
  await worker.tick();
  assert.deepEqual(attempts, ['限流第一张']);
  store.advance(100);
  await worker.tick();
  assert.deepEqual(attempts, ['限流第一张', '限流第一张', '限流第二张']);
  assert.equal((await api.json(`/jobs/${second.jobId}`)).status, 'succeeded');
});

test('production session cookies use Secure and CORS is restricted to configured origins', async t => {
  const allowed = 'https://iouu.example';
  const store = fixture(t, { config: { production: true, allowedOrigins: new Set([allowed]) } });
  const { base } = await store.open();
  const response = await fetch(`${base}/api/v1/session`, {
    method: 'POST', headers: { Origin: allowed, 'Content-Type': 'application/json' }, body: JSON.stringify({ password }),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('access-control-allow-origin'), allowed);
  assert.equal(response.headers.get('access-control-allow-credentials'), 'true');
  assert.match(response.headers.get('set-cookie'), /^__Host-iouu-ai=.*; Secure$/);
  const options = await fetch(`${base}/api/v1/jobs`, { method: 'OPTIONS', headers: { Origin: allowed } });
  assert.equal(options.status, 204);
  assert.match(options.headers.get('access-control-allow-headers'), /X-CSRF-Token/);
  const other = await fetch(`${base}/api/v1/jobs`, { method: 'OPTIONS', headers: { Origin: 'https://another.example' } });
  assert.equal(other.status, 403);
  assert.equal(other.headers.get('access-control-allow-origin'), null);
});
