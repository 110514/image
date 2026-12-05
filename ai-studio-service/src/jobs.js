import { readFileSync } from 'node:fs';
import path from 'node:path';
import { HttpError, invalid } from './errors.js';
import { getIdempotency, idempotencyKey, readSize } from './providers.js';
import { digest, iso, makeId } from './storage.js';

const active = ['queued', 'running'];
const missingJob = () => new HttpError(404, 'JOB_NOT_FOUND', '没有找到此生图任务。');
const sizeUnsupported = () => new HttpError(422, 'MODEL_SIZE_UNSUPPORTED', '该模型未确认支持此尺寸。', { field: 'size' });
export const imageFile = (config, jobId, number) => path.join(config.imageDir, `${jobId}-${number}.image`);

export function settleJob(store, jobId, now) {
  const counts = store.get(`SELECT COUNT(*) AS count, SUM(status='succeeded') AS succeeded,
    SUM(status='failed') AS failed, SUM(attempts>0) AS attempted FROM slots WHERE job_id=?`, jobId);
  if (counts.succeeded + counts.failed === counts.count) {
    const status = counts.succeeded === counts.count ? 'succeeded' : counts.succeeded > 0 ? 'partial_failed' : 'failed';
    store.run('UPDATE jobs SET status=?,finished_at=? WHERE id=?', status, now, jobId);
  } else if (counts.attempted) store.run("UPDATE jobs SET status='running' WHERE id=?", jobId);
}

export function createJobs({ store, providers, config, clock, kick }) {
  const job = id => store.get('SELECT rowid,* FROM jobs WHERE id=?', id);
  function expectJob(id) {
    const result = job(id);
    if (!result) throw missingJob();
    return result;
  }
  function readSlots(id) { return store.all('SELECT * FROM slots WHERE job_id=? ORDER BY number', id); }
  function receipt(row) { return { jobId: row.id, status: row.status, pollAfterMs: active.includes(row.status) ? config.pollAfterMs : null }; }
  function summary(row, slots) {
    const succeeded = slots.filter(slot => slot.status === 'succeeded').length;
    const failed = slots.filter(slot => slot.status === 'failed').length;
    return {
      ...receipt(row), modelId: row.model, size: row.size, prompt: row.prompt, count: row.count,
      requested: row.count, succeeded, failed, remaining: row.count - succeeded - failed,
      createdAt: iso(row.created_at), completedAt: iso(row.finished_at), retryOf: row.retry_of,
    };
  }
  function estimate(row) {
    if (!active.includes(row.status)) return { queueAhead: 0, estimatedRemainingSeconds: null };
    const pending = store.all(`SELECT s.*,j.revision,j.model,j.size FROM slots s JOIN jobs j ON s.job_id=j.id
      WHERE j.rowid<=? AND j.status IN ('queued','running') AND s.status IN ('queued','running')
      ORDER BY j.rowid,s.number`, row.rowid);
    const queueAhead = new Set(pending.filter(slot => slot.job_id !== row.id).map(slot => slot.job_id)).size;
    const now = clock();
    let low = 0, high = 0;
    const sampled = new Map();
    for (const slot of pending) {
      const key = JSON.stringify([slot.revision, slot.model, slot.size]);
      if (!sampled.has(key)) {
        const history = store.all(`SELECT s.duration_ms FROM slots s JOIN jobs j ON s.job_id=j.id
          WHERE j.revision=? AND j.model=? AND j.size IS ? AND s.status='succeeded' AND s.duration_ms>0
          ORDER BY j.rowid DESC,s.number DESC LIMIT 50`, slot.revision, slot.model, slot.size);
        sampled.set(key, history.map(sample => sample.duration_ms).sort((a,b) => a-b));
      }
      const history = sampled.get(key);
      if (history.length < 3) return { queueAhead, estimatedRemainingSeconds: null };
      const median = history[Math.ceil(history.length * .5)-1];
      const p90 = history[Math.ceil(history.length * .9)-1];
      const elapsed = slot.started_at == null ? 0 : now - slot.started_at;
      if (elapsed >= p90 * 2) return { queueAhead, estimatedRemainingSeconds: null };
      const blocking = Math.max(0, slot.available_at - now);
      low = Math.max(low, blocking) + Math.max(0, median - elapsed);
      high = Math.max(high, blocking) + Math.max(1000, p90 - elapsed);
    }
    return { queueAhead, estimatedRemainingSeconds: { low: Math.ceil(low / 1000), high: Math.ceil(high / 1000) } };
  }
  function detail(id) {
    const row = expectJob(id);
    const slots = readSlots(id);
    return {
      ...summary(row, slots), ...estimate(row),
      images: slots.map(slot => {
        const imagePath = `/api/v1/jobs/${id}/images/${slot.number}`;
        const available = !!slot.mime && slot.expires_at > clock();
        return {
          slot: slot.number, status: slot.status,
          imagePath: available ? imagePath : undefined,
          expiresAt: slot.expires_at == null ? undefined : iso(slot.expires_at),
          availableAt: slot.status === 'queued' && slot.available_at > clock() ? iso(slot.available_at) : undefined,
          error: slot.error_code ? { code: slot.error_code, message: slot.error_message, retryable: !!slot.retryable } : undefined,
        };
      }),
    };
  }
  function list(query) {
    const limit = Number(query.get('limit') ?? 20);
    const cursor = Number(query.get('cursor') ?? Number.MAX_SAFE_INTEGER);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw invalid('limit', '每页任务数须在 1 至 100 之间。');
    if (!Number.isSafeInteger(cursor) || cursor < 1) throw invalid('cursor', '任务列表游标无效。');
    const rows = store.all('SELECT rowid,* FROM jobs WHERE rowid<? ORDER BY rowid DESC LIMIT ?', cursor, limit + 1);
    return { jobs: rows.slice(0, limit).map(row => summary(row, readSlots(row.id))), nextCursor: rows.length > limit ? String(rows[limit - 1].rowid) : null };
  }
  function enqueue({ revision, modelId, prompt, size, count }, retryOf = null, parents = []) {
    const id = makeId('job');
    const now = clock();
    store.run(`INSERT INTO jobs(id,revision,model,prompt,size,count,status,created_at,retry_of)
      VALUES(?,?,?,?,?,?,'queued',?,?)`, id, revision, modelId, prompt, size, count, now, retryOf);
    for (let slot = 1; slot <= count; slot++) {
      store.run(`INSERT INTO slots(job_id,number,status,available_at,parent_job,parent_number)
        VALUES(?,?,'queued',?,?,?)`, id, slot, now, retryOf, parents[slot - 1] ?? null);
    }
    return job(id);
  }
  function submit(body, key) {
    const count = body.count;
    if (!Number.isInteger(count) || count < 1 || count > 4) throw invalid('count', '请选择 1 至 4 张图片。');
    if (typeof body.prompt !== 'string' || !body.prompt.trim() || body.prompt.length > 12000) throw invalid('prompt', '填写 1 至 12000 字的生图提示词。');
    const normalized = { revision: body.providerRevision, modelId: body.modelId, prompt: body.prompt.trim(), size: readSize(body.size), count };
    const result = recordJob('create', key, normalized, () => {
      const { revision, modelId, size } = normalized;
      providers.requireCurrent(revision);
      const capability = providers.requireCapability(revision, modelId, 'imageGeneration');
      if (size && !capability.sizes.includes(size)) throw sizeUnsupported();
      if (count > capability.maxImagesPerJob) throw invalid('count', '张数超过该模型已验证的上限。');
      return enqueue(normalized);
    });
    return result;
  }
  function retry(id, body, key) {
    if (!Array.isArray(body.slots) || !body.slots.length || body.slots.length > 4 || body.slots.some(slot => !Number.isInteger(slot) || slot < 1 || slot > 4)) {
      throw invalid('slots', '选择有效的失败图片序号。');
    }
    const numbers = [...new Set(body.slots)].sort((a,b) => a-b);
    return recordJob(`retry:${id}`, key, numbers, () => {
      const original = expectJob(id);
      providers.requireCurrent(original.revision);
      const slots = readSlots(id);
      for (const number of numbers) {
        const slot = slots[number - 1];
        if (slot?.status !== 'failed' || !slot.retryable) throw invalid('slots', '只能补生成明确可重试的失败图片。');
        const repeat = store.get(`SELECT 1 FROM slots WHERE parent_job=? AND parent_number=? AND status IN ('queued','running')`, id, number);
        if (repeat) throw new HttpError(409, 'RETRY_IN_PROGRESS', '已经有进行中的补图任务。');
      }
      return enqueue({ revision: original.revision, modelId: original.model, prompt: original.prompt, size: original.size, count: numbers.length }, id, numbers);
    });
  }
  function recordJob(scope, key, payload, create) {
    key = idempotencyKey(key);
    const hash = digest(JSON.stringify(payload));
    const result = store.transaction(() => {
      const saved = getIdempotency(store, scope, key, hash);
      if (saved) return expectJob(saved.job_id);
      const newJob = create();
      store.run('INSERT INTO idempotency(scope,key,request_hash,job_id,created_at) VALUES(?,?,?,?,?)', scope, key, hash, newJob.id, clock());
      return newJob;
    });
    kick();
    return receipt(result);
  }
  function image(id, number) {
    expectJob(id);
    const row = store.get('SELECT * FROM slots WHERE job_id=? AND number=?', id, number);
    if (!row || row.status !== 'succeeded') throw new HttpError(404, 'IMAGE_NOT_FOUND', '此图片尚不可用。');
    if (row.expires_at <= clock()) throw new HttpError(410, 'IMAGE_EXPIRED', '图片已超过保留期限。');
    try { return { bytes: readFileSync(imageFile(config,id,number)), mime: row.mime }; }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      throw new HttpError(404, 'IMAGE_NOT_FOUND', '归档图片已不可用。');
    }
  }
  return { submit, list, detail, retry, image };
}
