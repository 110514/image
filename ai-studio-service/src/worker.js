import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { UpstreamError } from './errors.js';
import { imageInfo } from './images.js';
import { imageFile, settleJob } from './jobs.js';
import { makeId } from './storage.js';

const DAY = 24 * 60 * 60 * 1000;
const uncertain = { code: 'UPSTREAM_OUTCOME_UNKNOWN', message: '无法确认服务商是否已生成或计费，请核对服务商记录。', retryable: false };
const occupied = "status='running' AND lease_token=?";

export function createWorker({ store, adapter, config, clock, enabled = true }) {
  let inFlight;
  let stopped = false;
  let nextMaintenance = 0;
  let interval;
  function updateImage(slot, info, now, duration) {
    store.run(`UPDATE slots SET status='succeeded',mime=?,expires_at=?,duration_ms=?,lease_token=NULL,lease_until=NULL,
      error_code=NULL,error_message=NULL,retryable=0 WHERE job_id=? AND number=?`,
      info.mime, now + config.imageTtlMs, duration, slot.job_id, slot.number);
    settleJob(store, slot.job_id, now);
  }
  function fail(slot, error, now) {
    store.run(`UPDATE slots SET status='failed',lease_token=NULL,lease_until=NULL,error_code=?,error_message=?,retryable=?
      WHERE job_id=? AND number=?`, error.code, error.message, Number(!!error.retryable), slot.job_id, slot.number);
    settleJob(store, slot.job_id, now);
  }
  function recover(now) {
    for (const slot of store.all("SELECT * FROM slots WHERE status='running' AND lease_until<=?", now)) {
      let info;
      try { info = imageInfo(readFileSync(imageFile(config, slot.job_id, slot.number)), config.maxImageBytes); }
      catch (error) { if (error.code !== 'ENOENT' && !(error instanceof UpstreamError)) throw error; }
      if (info) updateImage(slot, info, now, null);
      else if (slot.started_at == null) {
        store.run("UPDATE slots SET status='queued',lease_token=NULL,lease_until=NULL WHERE job_id=? AND number=?", slot.job_id, slot.number);
      } else fail(slot, uncertain, now);
    }
  }
  function maintenance(now) {
    if (now < nextMaintenance) return;
    store.run('DELETE FROM sessions WHERE expires_at<=?', now);
    store.run(`DELETE FROM idempotency WHERE created_at<=? AND (job_id IS NULL OR job_id IN
      (SELECT id FROM jobs WHERE status NOT IN ('queued','running')))`, now - DAY);
    store.run(`UPDATE providers SET secret=NULL WHERE active=0 AND secret IS NOT NULL AND revision NOT IN
      (SELECT revision FROM jobs WHERE status IN ('queued','running'))`);
    const expired = store.all('SELECT job_id,number FROM slots WHERE expires_at<=? AND mime IS NOT NULL LIMIT 100', now);
    for (const slot of expired) {
      try { unlinkSync(imageFile(config, slot.job_id, slot.number)); }
      catch (error) { if (error.code !== 'ENOENT') continue; }
      store.run('UPDATE slots SET mime=NULL WHERE job_id=? AND number=?', slot.job_id, slot.number);
    }
    nextMaintenance = now + 60_000;
  }
  function claim() {
    return store.transaction(() => {
      const now = clock();
      recover(now);
      maintenance(now);
      if (store.get("SELECT 1 FROM slots WHERE status='running' LIMIT 1")) return null;
      const slot = store.get(`SELECT s.*,j.revision,j.model,j.prompt,j.size FROM slots s JOIN jobs j ON s.job_id=j.id
        WHERE j.status IN ('queued','running') AND s.status='queued' ORDER BY j.rowid,s.number LIMIT 1`);
      if (!slot || slot.available_at > now) return null;
      const token = makeId('lease');
      store.run("UPDATE slots SET status='running',lease_token=?,lease_until=?,started_at=NULL WHERE job_id=? AND number=?", token, now + config.leaseMs, slot.job_id, slot.number);
      store.run("UPDATE jobs SET status='running' WHERE id=?", slot.job_id);
      return { ...slot, lease_token: token };
    });
  }
  function owned(slot) {
    return store.get(`SELECT 1 FROM slots WHERE job_id=? AND number=? AND ${occupied}`, slot.job_id, slot.number, slot.lease_token);
  }
  function finalizeError(slot, error) {
    store.transaction(() => {
      if (!owned(slot)) return;
      const now = clock();
      if (error instanceof UpstreamError && error.safeToRetry && slot.attempts < 2) {
        const delay = Math.max(1000 * (2 ** slot.attempts), (error.retryAfter ?? 0) * 1000);
        store.run(`UPDATE slots SET status='queued',lease_token=NULL,lease_until=NULL,started_at=NULL,available_at=?
          WHERE job_id=? AND number=?`, now + delay, slot.job_id, slot.number);
        return;
      }
      const explicit = error instanceof UpstreamError && !['UPSTREAM_NETWORK', 'UPSTREAM_TIMEOUT', 'UPSTREAM_UNAVAILABLE', 'UPSTREAM_INVALID_RESPONSE', 'UPSTREAM_RESPONSE_TOO_LARGE'].includes(error.code);
      fail(slot, explicit ? error : uncertain, now);
      if (['UPSTREAM_AUTH_FAILED', 'PROVIDER_CREDENTIALS_UNAVAILABLE'].includes(error.code)) {
        const affected = store.all(`SELECT s.job_id,s.number FROM slots s JOIN jobs j ON s.job_id=j.id
          WHERE j.revision=? AND s.status='queued'`, slot.revision);
        for (const waiting of affected) fail(waiting, error, now);
      }
    });
  }
  async function generate(slot) {
    const row = store.get('SELECT * FROM providers WHERE revision=?', slot.revision);
    let connection;
    try { if (row?.secret) connection = store.connection(row); } catch { /* Report a public credential error. */ }
    if (!connection) {
      finalizeError(slot, new UpstreamError('PROVIDER_CREDENTIALS_UNAVAILABLE', '此任务的服务商密钥不可用。'));
      return;
    }
    const start = clock();
    const marked = store.run(`UPDATE slots SET attempts=attempts+1,started_at=?,lease_until=? WHERE job_id=? AND number=? AND ${occupied}`,
      start, start + config.leaseMs, slot.job_id, slot.number, slot.lease_token);
    if (!marked.changes) return;
    const heartbeat = setInterval(() => {
      try {
        store.run(`UPDATE slots SET lease_until=? WHERE job_id=? AND number=? AND ${occupied}`,
          clock() + config.leaseMs, slot.job_id, slot.number, slot.lease_token);
      } catch { /* An active execution remains protected until its previous lease expires. */ }
    }, Math.max(100, Math.floor(config.leaseMs / 3)));
    heartbeat.unref();
    const destination = imageFile(config, slot.job_id, slot.number);
    const temp = `${destination}.${slot.lease_token}.tmp`;
    try {
      const result = await adapter.generateImage(connection, { modelId: slot.model, prompt: slot.prompt, size: slot.size });
      const info = imageInfo(result.bytes, config.maxImageBytes);
      writeFileSync(temp, result.bytes, { flag: 'wx', mode: 0o600, flush: true });
      store.transaction(() => {
        if (!owned(slot)) return;
        renameSync(temp, destination);
        updateImage(slot, info, clock(), Math.max(1, clock() - start));
      });
    } catch (error) {
      finalizeError(slot, error);
    } finally {
      clearInterval(heartbeat);
      try { unlinkSync(temp); } catch { /* A completed rename already removed the temp file. */ }
    }
  }
  function tick() {
    if (stopped) return Promise.resolve();
    if (!inFlight) {
      inFlight = Promise.resolve().then(async () => {
        for (let slot = claim(); slot; slot = stopped ? null : claim()) await generate(slot);
      }).finally(() => { inFlight = undefined; });
    }
    return inFlight;
  }
  function kick() {
    if (!enabled || stopped) return;
    tick().catch(() => config.logger?.error('AI Studio worker encountered a storage error.'));
  }
  if (enabled) {
    interval = setInterval(kick, config.workerIntervalMs);
    interval.unref();
    kick();
  }
  return { tick, kick, async close() { stopped = true; clearInterval(interval); await inFlight; } };
}
