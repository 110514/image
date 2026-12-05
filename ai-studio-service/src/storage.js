import { DatabaseSync } from 'node:sqlite';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const digest = value => createHash('sha256').update(value).digest('hex');
export const makeId = prefix => `${prefix}_${randomBytes(16).toString('hex')}`;
export const iso = time => time == null ? null : new Date(time).toISOString();
const schema = `
CREATE TABLE IF NOT EXISTS providers (
  revision TEXT PRIMARY KEY, base_url TEXT NOT NULL, secret TEXT, active INTEGER NOT NULL,
  prompt_model TEXT, image_model TEXT, discovery_status TEXT, checked_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS current_provider ON providers(active) WHERE active=1;
CREATE TABLE IF NOT EXISTS models (
  revision TEXT NOT NULL REFERENCES providers(revision), id TEXT NOT NULL, record TEXT NOT NULL,
  PRIMARY KEY (revision,id)
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY, csrf TEXT NOT NULL, expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY, revision TEXT NOT NULL REFERENCES providers(revision), model TEXT NOT NULL,
  prompt TEXT NOT NULL, size TEXT, count INTEGER NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL,
  finished_at INTEGER, retry_of TEXT REFERENCES jobs(id)
);
CREATE INDEX IF NOT EXISTS job_queue ON jobs(status, created_at);
CREATE TABLE IF NOT EXISTS slots (
  job_id TEXT NOT NULL REFERENCES jobs(id), number INTEGER NOT NULL, status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0, available_at INTEGER NOT NULL, started_at INTEGER,
  lease_token TEXT, lease_until INTEGER, mime TEXT, expires_at INTEGER, duration_ms INTEGER,
  error_code TEXT, error_message TEXT, retryable INTEGER NOT NULL DEFAULT 0,
  parent_job TEXT REFERENCES jobs(id), parent_number INTEGER,
  PRIMARY KEY (job_id,number)
);
CREATE INDEX IF NOT EXISTS slot_schedule ON slots(status,available_at);
CREATE INDEX IF NOT EXISTS slot_parent ON slots(parent_job,parent_number,status);
CREATE TABLE IF NOT EXISTS idempotency (
  scope TEXT NOT NULL, key TEXT NOT NULL, request_hash TEXT NOT NULL, job_id TEXT REFERENCES jobs(id),
  result TEXT, created_at INTEGER NOT NULL, PRIMARY KEY (scope,key)
);
PRAGMA user_version=1;
`;

export function openStorage(config) {
  if (config.databaseFile !== ':memory:') mkdirSync(dirname(config.databaseFile), { recursive: true, mode: 0o700 });
  mkdirSync(config.imageDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(config.databaseFile);
  try {
    db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000');
    const version = db.prepare('PRAGMA user_version').get().user_version;
    if (version > 1) throw new Error('Unsupported newer SQLite schema.');
    db.exec('BEGIN IMMEDIATE');
    db.exec(schema);
    db.exec('COMMIT');
  } catch (error) {
    db.close();
    throw error;
  }
  const cache = new Map();
  const statement = sql => {
    if (!cache.has(sql)) cache.set(sql, db.prepare(sql));
    return cache.get(sql);
  };
  function transaction(operation) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = operation();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  function seal(secret, revision, baseUrl) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', config.masterKey, iv);
    cipher.setAAD(Buffer.from(`${revision}\n${baseUrl}`));
    const body = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
  }
  function connection(row) {
    const packed = Buffer.from(row.secret, 'base64');
    const cipher = createDecipheriv('aes-256-gcm', config.masterKey, packed.subarray(0, 12));
    cipher.setAAD(Buffer.from(`${row.revision}\n${row.base_url}`));
    cipher.setAuthTag(packed.subarray(12, 28));
    const apiKey = Buffer.concat([cipher.update(packed.subarray(28)), cipher.final()]).toString('utf8');
    return { baseUrl: row.base_url, revision: row.revision, apiKey };
  }
  return {
    get: (sql, ...args) => statement(sql).get(...args),
    all: (sql, ...args) => statement(sql).all(...args),
    run: (sql, ...args) => statement(sql).run(...args),
    transaction, seal, connection,
    close: () => db.close(),
  };
}
