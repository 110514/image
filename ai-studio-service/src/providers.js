import { HttpError, UpstreamError, identifier, invalid } from './errors.js';
import { digest, iso, makeId } from './storage.js';
import { imageInfo } from './images.js';
import { sizePattern } from './openai-compatible.js';

const adapterName = 'openai-compatible';
const initialModel = (id, source) => ({
  id, source, imageGeneration: 'unknown', promptOptimization: 'unknown', sizes: [], advertisedSizes: [],
  maxImagesPerRequest: null, maxImagesPerJob: null, outputFormats: [], capabilitiesCheckedAt: null,
});
export const revisionError = () => new HttpError(409, 'PROVIDER_REVISION_CONFLICT', '连接已更新，请刷新后重试。');

export function idempotencyKey(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._:-]{8,160}$/.test(value)) {
    throw invalid('Idempotency-Key', '提交时需要有效的 Idempotency-Key。');
  }
  return value;
}

export function getIdempotency(store, scope, key, hash) {
  const saved = store.get('SELECT * FROM idempotency WHERE scope=? AND key=?', scope, key);
  if (saved && saved.request_hash !== hash) throw new HttpError(409, 'IDEMPOTENCY_CONFLICT', '重复提交的内容与原请求不同。');
  return saved;
}

export function readSize(size) {
  if (size == null || size === '') return null;
  if (typeof size !== 'string' || !sizePattern.test(size) || size.split('x').some(side => Number(side) > 8192)) throw invalid('size', '填写有效的图片尺寸。');
  return size;
}

function optimizeResult(result) {
  if (!result || typeof result.prompt !== 'string' || !result.prompt.trim() || result.prompt.length > 12000 ||
      !Array.isArray(result.notes) || result.notes.length > 10 || result.notes.some(note => typeof note !== 'string' || note.length > 500)) {
    throw new UpstreamError('PROMPT_OUTPUT_INVALID', '服务商返回了无法使用的提示词，请编辑原文或重试。');
  }
  return { prompt: result.prompt.trim(), notes: result.notes };
}

export function createProviders({ store, policy, adapter, config, clock }) {
  const current = () => store.get('SELECT * FROM providers WHERE active=1');
  const model = (revision, id) => {
    const row = store.get('SELECT record FROM models WHERE revision=? AND id=?', revision, id);
    return row && JSON.parse(row.record);
  };
  const models = revision => store.all('SELECT record FROM models WHERE revision=? ORDER BY id', revision).map(row => JSON.parse(row.record));
  const setModel = (revision, record) => store.run(`INSERT INTO models(revision,id,record) VALUES(?,?,?)
    ON CONFLICT(revision,id) DO UPDATE SET record=excluded.record`, revision, record.id, JSON.stringify(record));
  function publicProvider(row = current()) {
    if (!row) return { provider: null };
    return {
      providerRevision: row.revision, adapter: adapterName, baseUrl: row.base_url, hasKey: !!row.secret,
      promptModelId: row.prompt_model, imageModelId: row.image_model, discoveryStatus: row.discovery_status,
      checkedAt: iso(row.checked_at), models: models(row.revision),
    };
  }
  function requireCurrent(revision) {
    const row = current();
    if (!row?.secret || row.revision !== revision) throw revisionError();
    return row;
  }
  function requireCapability(revision, id, type, field = 'modelId') {
    const record = model(revision, identifier(id, field));
    if (record?.[type] !== 'supported') throw new HttpError(422, 'MODEL_UNVERIFIED', '请先验证模型的对应用途。', { field });
    return record;
  }
  function putProvider(body) {
    const baseUrl = policy.normalizeBase(body.baseUrl);
    if (body.adapter !== adapterName) throw invalid('adapter', '请选择 OpenAI 兼容 API。');
    if (body.apiKey !== undefined && (typeof body.apiKey !== 'string' || !/^[\x21-\x7e]{1,2048}$/.test(body.apiKey))) throw invalid('apiKey', '填写有效的 API Key。');
    return store.transaction(() => {
      const existing = current();
      if ((existing?.revision ?? null) !== body.expectedRevision) throw revisionError();
      if (existing?.base_url === baseUrl && body.apiKey === undefined) return publicProvider(existing);
      if (!body.apiKey) throw invalid('apiKey', '保存新地址时需要提供 API Key。');
      if (existing?.base_url === baseUrl && body.apiKey === store.connection(existing).apiKey) return publicProvider(existing);
      const revision = makeId('prv');
      store.run('UPDATE providers SET active=0 WHERE active=1');
      store.run('INSERT INTO providers(revision,base_url,secret,active) VALUES(?,?,?,1)', revision, baseUrl, store.seal(body.apiKey, revision, baseUrl));
      return publicProvider();
    });
  }
  async function discover({ providerRevision }) {
    const row = requireCurrent(providerRevision);
    let candidates, state, issue;
    try {
      candidates = await adapter.listModels(store.connection(row));
      if (!Array.isArray(candidates)) throw new UpstreamError('UPSTREAM_INVALID_RESPONSE', '服务商没有返回有效的模型列表。');
      state = 'available';
    } catch (error) {
      if (!(error instanceof UpstreamError)) throw error;
      state = error.code === 'UPSTREAM_AUTH_FAILED' ? 'auth_failed' : 'unavailable';
      issue = { code: error.code, message: error.message, retryable: error.retryable };
    }
    return store.transaction(() => {
      requireCurrent(providerRevision);
      for (const candidate of candidates ?? []) {
        const id = typeof candidate === 'string' ? candidate : candidate?.id;
        if (typeof id !== 'string' || id.length > 200 || !/^[\w][\w./:@-]*$/.test(id)) continue;
        const record = model(providerRevision, id) ?? initialModel(id, 'discovered');
        if (Array.isArray(candidate.advertisedSizes)) record.advertisedSizes = candidate.advertisedSizes.filter(size => typeof size === 'string' && sizePattern.test(size)).slice(0, 20);
        setModel(providerRevision, record);
      }
      const now = clock();
      store.run('UPDATE providers SET discovery_status=?,checked_at=? WHERE revision=?', state, now, providerRevision);
      return { providerRevision, discoveryStatus: state, checkedAt: iso(now), models: models(providerRevision), issue };
    });
  }
  function defaults(body) {
    return store.transaction(() => {
      const row = requireCurrent(body.providerRevision);
      const check = (field, capability, currentId) => {
        if (body[field] === undefined) return currentId;
        if (body[field] === null) return null;
        return requireCapability(row.revision, body[field], capability, field).id;
      };
      const prompt = check('promptModelId', 'promptOptimization', row.prompt_model);
      const image = check('imageModelId', 'imageGeneration', row.image_model);
      store.run('UPDATE providers SET prompt_model=?,image_model=? WHERE revision=?', prompt, image, row.revision);
      return publicProvider();
    });
  }
  async function optimize({ providerRevision, modelId, imageModelId, input }) {
    const row = requireCurrent(providerRevision);
    requireCapability(row.revision, modelId, 'promptOptimization');
    if (imageModelId != null) identifier(imageModelId, 'imageModelId');
    if (typeof input !== 'string' || !input.trim() || input.length > 8000) throw invalid('input', '填写 1 至 8000 字的画面需求。');
    return optimizeResult(await adapter.optimizePrompt(store.connection(row), { modelId, imageModelId, input: input.trim() }));
  }
  async function checkModel(body, key) {
    const { providerRevision, purpose } = body;
    if (!['image_generation', 'prompt_optimization'].includes(purpose)) throw invalid('purpose', '选择模型用途。');
    const id = identifier(body.modelId);
    const paid = purpose === 'image_generation';
    const size = paid ? readSize(body.size) : null;
    const row = requireCurrent(providerRevision);
    const scope = 'probe';
    const hash = digest(JSON.stringify([providerRevision, id, purpose, size]));
    if (paid) {
      if (body.confirmPaidProbe !== true) throw invalid('confirmPaidProbe', '生图测试可能计费，请确认后提交。');
      key = idempotencyKey(key);
      const saved = store.transaction(() => {
        const existing = getIdempotency(store, scope, key, hash);
        if (!existing) store.run('INSERT INTO idempotency(scope,key,request_hash,created_at) VALUES(?,?,?,?)', scope, key, hash, clock());
        return existing;
      });
      if (saved) {
        if (!saved.result) throw new HttpError(409, 'PROBE_OUTCOME_PENDING', '测试正在进行或结果未确认，请避免重复付费测试。');
        const result = JSON.parse(saved.result);
        if (result.failure) throw new HttpError(result.failure.status, result.failure.code, result.failure.message, result.failure);
        return result;
      }
    }
    const capability = paid ? 'imageGeneration' : 'promptOptimization';
    try {
      const result = paid
        ? await adapter.generateImage(store.connection(row), { modelId: id, size, prompt: 'A single blue circle centered on a plain light background.' })
        : optimizeResult(await adapter.optimizePrompt(store.connection(row), { modelId: id, input: '蓝色圆形，纯色背景。' }));
      if (paid) imageInfo(result.bytes, config.maxImageBytes);
      return store.transaction(() => {
        requireCurrent(providerRevision);
        const record = model(providerRevision, id) ?? initialModel(id, 'manual');
        record[capability] = 'supported';
        record.capabilitiesCheckedAt = iso(clock());
        if (paid) {
          if (size && !record.sizes.includes(size)) record.sizes.push(size);
          record.maxImagesPerRequest = 1;
          record.maxImagesPerJob = 4;
          if (['url', 'base64'].includes(result.outputFormat) && !record.outputFormats.includes(result.outputFormat)) record.outputFormats.push(result.outputFormat);
        }
        setModel(providerRevision, record);
        const response = { providerRevision, model: record };
        if (paid) store.run('UPDATE idempotency SET result=? WHERE scope=? AND key=?', JSON.stringify(response), scope, key);
        return response;
      });
    } catch (error) {
      if (paid && (error instanceof HttpError || error instanceof UpstreamError)) {
        const failure = { status: error.status, code: error.code, message: error.message, retryable: error.retryable, retryAfter: error.retryAfter };
        store.run('UPDATE idempotency SET result=? WHERE scope=? AND key=?', JSON.stringify({ failure }), scope, key);
      }
      if (error instanceof UpstreamError && ['UPSTREAM_ROUTE_UNAVAILABLE', 'UPSTREAM_REQUEST_REJECTED'].includes(error.code)) {
        // A generic gateway 404 or rejection can describe its route or a particular parameter.
        // Retain prior evidence and record an unverified manual candidate for later use.
        store.transaction(() => {
          requireCurrent(providerRevision);
          if (!model(providerRevision, id)) setModel(providerRevision, initialModel(id, 'manual'));
        });
      }
      throw error;
    }
  }
  return { publicProvider, requireCurrent, requireCapability, putProvider, discover, defaults, optimize, checkModel };
}
