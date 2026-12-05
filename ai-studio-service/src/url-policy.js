import https from 'node:https';
import { lookup as dnsLookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { HttpError, UpstreamError } from './errors.js';

const denied = new BlockList();
for (const [prefix, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4], ['168.63.129.16', 32],
]) denied.addSubnet(prefix, bits, 'ipv4');
for (const [prefix, bits] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
]) denied.addSubnet(prefix, bits, 'ipv6');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

export function isPublicIp(address) {
  const family = isIP(address);
  if (family === 4) return !denied.check(address, 'ipv4');
  return family === 6 && !address.includes('%') && globalV6.check(address, 'ipv6') && !denied.check(address, 'ipv6');
}

function approvedHosts(values) {
  return new Set(values.map(value => {
    if (!/^[\p{L}\p{N}.-]+(?::\d+)?$/u.test(value)) throw new Error('Invalid configured upstream hostname:port.');
    const url = new URL(`https://${value}`);
    if (url.hostname.endsWith('.') || isIP(url.hostname) || !url.hostname.includes('.')) {
      throw new Error('Approved upstream hosts must be DNS hostnames.');
    }
    return `${url.hostname}:${url.port || '443'}`;
  }));
}

function cleanBase(value) {
  if (typeof value !== 'string' || value.length > 2000 || !/^https:\/\//i.test(value) || /[\s\\?#%@]/u.test(value)) return null;
  const slash = value.indexOf('/', 'https://'.length);
  const rawPath = slash === -1 ? '' : value.slice(slash);
  if (!/^(?:\/[\w.~-]+)*\/?$/.test(rawPath) || rawPath.split('/').some(part => part === '.' || part === '..')) return null;
  try { return new URL(value); } catch { return null; }
}

const networkError = () => new UpstreamError('UPSTREAM_NETWORK', '无法连接服务商。');

export function createUrlPolicy({ upstreamHosts = [], imageHosts = [], lookup = dnsLookup } = {}) {
  const upstream = approvedHosts(upstreamHosts);
  const images = new Set([...upstream, ...approvedHosts(imageHosts)]);
  function permits(url, kind) {
    const allowed = kind === 'image' ? images : upstream;
    return url.protocol === 'https:' && !url.username && !url.password && !url.hash && allowed.has(`${url.hostname}:${url.port || '443'}`);
  }
  return {
    normalizeBase(value) {
      const url = cleanBase(value);
      if (!url || !permits(url, 'api')) throw new HttpError(422, 'UPSTREAM_URL_DENIED', '填写已批准的 HTTPS API 基础地址。', { field: 'baseUrl' });
      return url.href.replace(/\/$/, '');
    },
    async resolve(value, kind) {
      let url;
      try { url = new URL(value); } catch { throw networkError(); }
      if (!permits(url, kind)) throw new UpstreamError('UPSTREAM_URL_DENIED', '服务商返回了未批准的地址。');
      let addresses;
      try { addresses = await lookup(url.hostname, { all: true, verbatim: true }); } catch { throw networkError(); }
      if (!addresses.length || addresses.some(entry => isIP(entry.address) !== entry.family || !isPublicIp(entry.address))) {
        throw new UpstreamError('UPSTREAM_ADDRESS_DENIED', '服务商地址解析到了受限制的网络。');
      }
      return { url, addresses };
    },
  };
}

function boundedResponse(response, limit, consume) {
  const declared = Number(response.headers['content-length']);
  if (declared > limit) {
    response.destroy();
    throw new UpstreamError('UPSTREAM_RESPONSE_TOO_LARGE', '服务商返回的数据超出大小限制。');
  }
  return consume(response);
}

async function collect(iterable, limit) {
  const chunks = [];
  let length = 0;
  for await (const chunk of iterable) {
    const bytes = Buffer.from(chunk);
    length += bytes.length;
    if (length > limit) throw new UpstreamError('UPSTREAM_RESPONSE_TOO_LARGE', '服务商返回的数据超出大小限制。');
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, length);
}

export function createTransport({ policy, request = https.request, fetch } = {}) {
  return async function transport(value, { kind = 'api', method = 'GET', headers = {}, body, limit, timeoutMs }) {
    const timeout = AbortSignal.timeout(timeoutMs);
    const timeoutError = new UpstreamError('UPSTREAM_TIMEOUT', '等待服务商响应超时。', { status: 504 });
    let rejectOnAbort;
    const abort = new Promise((_, reject) => {
      rejectOnAbort = () => reject(timeoutError);
      timeout.addEventListener('abort', rejectOnAbort, { once: true });
    });
    const operation = async () => {
      const { url, addresses } = await policy.resolve(value, kind);
      timeout.throwIfAborted();
      if (fetch) {
        const response = await fetch(url, { method, headers, body, redirect: 'manual', signal: timeout });
        if (response.status >= 300 && response.status < 400) return { status: response.status, headers: response.headers, bytes: Buffer.alloc(0) };
        if (Number(response.headers.get('content-length')) > limit) {
          await response.body?.cancel();
          throw new UpstreamError('UPSTREAM_RESPONSE_TOO_LARGE', '服务商返回的数据超出大小限制。');
        }
        return { status: response.status, headers: response.headers, bytes: response.body ? await collect(response.body, limit) : Buffer.alloc(0) };
      }
      return new Promise((resolve, reject) => {
        const req = request(url, {
          method, headers, signal: timeout, agent: false, rejectUnauthorized: true,
          lookup(hostname, options, done) {
            if (hostname !== url.hostname) return done(networkError());
            if (options.all) return done(null, addresses);
            const chosen = addresses.find(address => !options.family || address.family === options.family);
            return chosen ? done(null, chosen.address, chosen.family) : done(networkError());
          },
        }, async response => {
          const status = response.statusCode;
          const responseHeaders = new Headers(response.headers);
          if (status >= 300 && status < 400) {
            response.destroy();
            resolve({ status, headers: responseHeaders, bytes: Buffer.alloc(0) });
            return;
          }
          try {
            const bytes = await boundedResponse(response, limit, stream => collect(stream, limit));
            resolve({ status, headers: responseHeaders, bytes });
          } catch (error) { reject(error); }
        });
        req.on('error', reject);
        req.end(body);
      });
    };
    try { return await Promise.race([operation(), abort]); } catch (error) {
      if (timeout.aborted) throw timeoutError;
      if (error instanceof UpstreamError) throw error;
      throw networkError();
    } finally { timeout.removeEventListener('abort', rejectOnAbort); }
  };
}
