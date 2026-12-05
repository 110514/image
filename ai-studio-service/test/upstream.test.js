import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import test from 'node:test';
import { createOpenAIAdapter } from '../src/openai-compatible.js';
import { createTransport, createUrlPolicy, isPublicIp } from '../src/url-policy.js';
import { loadConfig } from '../src/config.js';

const publicAddress = { address: '93.184.216.34', family: 4 };
const config = loadConfig({ AI_STUDIO_PASSWORD: 'choose-a-long-password', AI_STUDIO_MASTER_KEY: Buffer.alloc(32, 3).toString('base64') });
const connection = { baseUrl: 'https://api.gateway.example:8443/v1', apiKey: 'key-must-stay-on-api-origin' };
const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aVVUAAAAASUVORK5CYII=', 'base64');
const json = (body, options) => Response.json(body, options);
const policyWith = lookup => createUrlPolicy({ upstreamHosts: ['api.gateway.example:8443'], imageHosts: ['cdn.gateway.example'], lookup });

test('provider base URL and address allowlist reject private, special, mapped and mixed results', async () => {
  const policy = policyWith(async () => [publicAddress, { address: '::ffff:127.0.0.1', family: 6 }]);
  assert.equal(policy.normalizeBase(`${connection.baseUrl}/`), connection.baseUrl);
  for (const address of ['127.1.2.3', '10.0.0.2', '169.254.169.254', '100.64.0.1', '192.0.2.1', '172.20.1.1', '198.19.0.1', '240.0.0.1', '168.63.129.16', 'fe80::a', '::', '::1', 'fc00::', '::ffff:8.8.8.8', '2001:db8::1', '2002:7f00:1::1', '3fff::1']) {
    assert.equal(isPublicIp(address), false, address);
  }
  assert.equal(isPublicIp('2606:4700:4700::1111'), true);
  assert.equal(isPublicIp(publicAddress.address), true);
  const disallowed = [
    'http://api.gateway.example:8443/v1', 'https://api.gateway.example/v1',
    'https://api.gateway.example:8443/v1?d=1', 'https://user@api.gateway.example:8443/v1',
    'https://@api.gateway.example:8443/v1', 'https://api.gateway.example:8443/v1/../secret',
    'https://api.gateway.example:8443/%2f', 'https://127.1/v1',
  ];
  for (const url of disallowed) assert.throws(() => policy.normalizeBase(url), { code: 'UPSTREAM_URL_DENIED' });
  await assert.rejects(() => policy.resolve(`${connection.baseUrl}/models`, 'api'), { code: 'UPSTREAM_ADDRESS_DENIED' });
});

test('native transport passes vetted addresses to HTTPS while preserving original TLS hostname', async () => {
  const selected = [];
  const v6 = { address: '2606:4700:4700::1111', family: 6 };
  const policy = policyWith(async () => [v6, publicAddress]);
  const names = [];
  const fakeRequest = (url, opts, response) => {
    names.push(url.hostname);
    opts.lookup(url.hostname, { family: 4, all: false }, (error, ip, family) => {
      assert.ifError(error);
      selected.push({ address: ip, family });
    });
    opts.lookup(url.hostname, { all: true }, (error, addresses) => {
      assert.ifError(error);
      assert.deepEqual(addresses, [v6, publicAddress]);
    });
    assert.equal(opts.agent, false);
    assert.equal(opts.rejectUnauthorized, true);
    const request = new EventEmitter();
    request.end = () => {
      const stream = Readable.from(['ok']);
      stream.statusCode = 200;
      stream.headers = { 'content-length': '2' };
      response(stream);
    };
    return request;
  };
  const transport = createTransport({ policy, request: fakeRequest });
  assert.equal((await transport(`${connection.baseUrl}/models`, { limit: 32, timeoutMs: 200 })).bytes.toString(), 'ok');
  assert.deepEqual(names, ['api.gateway.example']);
  assert.deepEqual(selected, [publicAddress]);
});

test('OpenAI routes optimize and decode images without forwarding credentials to image CDN', async () => {
  const requests = [];
  const policy = policyWith(async () => [publicAddress]);
  const mockFetch = async (url, options) => {
    const pathname = url.pathname;
    requests.push({ path: pathname, host: url.hostname, ...options });
    if (pathname === '/v1/models') return json({ data: [{ id: 'my-model' }, { id: 'bad id' }] });
    if (pathname === '/v1/chat/completions') return json({ choices: [{ message: { content: '```json\n{"prompt":"蓝色圆形","notes":[]}\n```' } }] });
    if (pathname === '/v1/images/generations') {
      if (JSON.parse(options.body).prompt === 'base64') return json({ data: [{ b64_json: image.toString('base64') }] });
      return json({ data: [{ url: 'https://cdn.gateway.example/download?token=short-lived' }] });
    }
    if (pathname === '/download') return new Response(null, { status: 302, headers: { Location: '/image.png' } });
    if (pathname === '/image.png') return new Response(image);
    throw new Error('Unexpected mocked route');
  };
  const adapter = createOpenAIAdapter({ transport: createTransport({ policy, fetch: mockFetch }), config });
  assert.deepEqual(await adapter.listModels(connection), [{ id: 'my-model', advertisedSizes: [] }]);
  assert.deepEqual(await adapter.optimizePrompt(connection, { modelId: 'my-model', input: '蓝色圆形' }), { prompt: '蓝色圆形', notes: [] });
  assert.deepEqual(await adapter.generateImage(connection, { modelId: 'my-model', prompt: 'base64' }), { bytes: image, outputFormat: 'base64' });
  assert.deepEqual(await adapter.generateImage(connection, { modelId: 'my-model', prompt: 'url', size: '1024x1024' }), { bytes: image, outputFormat: 'url' });
  assert.equal(JSON.parse(requests[2].body).size, undefined);
  assert.equal(JSON.parse(requests[3].body).size, '1024x1024');
  for (const req of requests) {
    assert.equal(req.redirect, 'manual');
    assert.equal(req.headers.Authorization, req.host === 'api.gateway.example' ? `Bearer ${connection.apiKey}` : undefined);
  }
});

test('API redirects, disallowed CDN redirects, oversized and malformed responses are rejected', async () => {
  const policy = policyWith(async () => [publicAddress]);
  const makeAdapter = fetch => createOpenAIAdapter({ transport: createTransport({ policy, fetch }), config });
  const apiRedirect = makeAdapter(async () => new Response(null, { status: 302, headers: { Location: 'https://cdn.gateway.example' } }));
  await assert.rejects(() => apiRedirect.listModels(connection), { code: 'UPSTREAM_REDIRECT_DENIED' });
  let requests = 0;
  const cdnRedirect = makeAdapter(async url => {
    requests++;
    if (url.hostname === 'api.gateway.example') return json({ data: [{ url: 'https://cdn.gateway.example/image.png' }] });
    return new Response(null, { status: 302, headers: { Location: 'https://unapproved.example/image.png' } });
  });
  const buildImage = adapter => adapter.generateImage(connection, { modelId: 'my-model', prompt: 'forest' });
  await assert.rejects(() => buildImage(cdnRedirect), { code: 'UPSTREAM_URL_DENIED' });
  assert.equal(requests, 2);
  const malformed = makeAdapter(async () => json({ data: [{ b64_json: Buffer.from('<svg></svg>').toString('base64') }] }));
  await assert.rejects(() => buildImage(malformed), { code: 'IMAGE_UNAVAILABLE' });
  const limited = makeAdapter(async () => new Response('{}', { status: 429, headers: { 'Retry-After': '8' } }));
  await assert.rejects(() => buildImage(limited), { code: 'UPSTREAM_RATE_LIMITED', retryAfter: 8, safeToRetry: true });
  const transport = createTransport({ policy, fetch: async () => new Response('123456') });
  await assert.rejects(() => transport(`${connection.baseUrl}/models`, { limit: 3, timeoutMs: 300 }), { code: 'UPSTREAM_RESPONSE_TOO_LARGE' });
});
