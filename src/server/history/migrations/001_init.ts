/**
 * Migration 001 : schéma initial (cf. ARCHITECTURE D).
 * Le SQL est embarqué dans un module TypeScript : l'empaqueteur de Next ne sait pas
 * importer un fichier `.sql`, et le relire depuis le disque dépendrait du dossier courant.
 */
export const version = 1;

export const sql = /* sql */ `
CREATE TABLE IF NOT EXISTS connections (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  engine TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('uri', 'fields')),
  uri_without_password TEXT,
  scheme TEXT NOT NULL CHECK (scheme IN ('mongodb', 'mongodb+srv')),
  hosts_json TEXT NOT NULL,
  username TEXT,
  auth_source TEXT,
  auth_mechanism TEXT,
  tls_json TEXT NOT NULL,
  options_json TEXT NOT NULL,
  secret_storage TEXT NOT NULL CHECK (secret_storage IN ('keyring', 'session', 'none')),
  last_identity_json TEXT,
  last_tested_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS operations (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('migration', 'backup', 'restore', 'compare', 'import')),
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'cancelling', 'cancelled', 'failed', 'succeeded', 'interrupted')),
  phase TEXT NOT NULL DEFAULT '',
  source_conn_id TEXT,
  source_db TEXT,
  dest_conn_id TEXT,
  dest_db TEXT,
  params_json TEXT NOT NULL DEFAULT '{}',
  dest_state TEXT NOT NULL CHECK (dest_state IN ('untouched', 'partial', 'complete', 'not_applicable')),
  idempotency_key TEXT NOT NULL UNIQUE,
  docs_done INTEGER NOT NULL DEFAULT 0,
  bytes_done INTEGER NOT NULL DEFAULT 0,
  started_at TEXT,
  ended_at TEXT,
  duration_ms INTEGER,
  error_code TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_operations_type_created ON operations (type, created_at);
CREATE INDEX IF NOT EXISTS idx_operations_status ON operations (status);

CREATE TABLE IF NOT EXISTS operation_collections (
  op_id TEXT NOT NULL REFERENCES operations (id) ON DELETE CASCADE,
  source_ns TEXT NOT NULL,
  target_ns TEXT,
  docs_total INTEGER,
  docs_done INTEGER NOT NULL DEFAULT 0,
  bytes INTEGER,
  status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'done', 'failed')),
  PRIMARY KEY (op_id, source_ns)
);

CREATE TABLE IF NOT EXISTS operation_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  op_id TEXT NOT NULL REFERENCES operations (id) ON DELETE CASCADE,
  ts INTEGER NOT NULL,
  level TEXT NOT NULL CHECK (level IN ('info', 'warn', 'error')),
  source TEXT NOT NULL CHECK (source IN ('app', 'mongodump', 'mongorestore')),
  message TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_operation_logs_op ON operation_logs (op_id, id);

CREATE TABLE IF NOT EXISTS backups (
  id TEXT PRIMARY KEY,
  op_id TEXT,
  connection_id TEXT,
  db_name TEXT NOT NULL,
  collections_json TEXT NOT NULL,
  file_path TEXT NOT NULL UNIQUE,
  size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('backup', 'migration', 'import')),
  tool_version TEXT NOT NULL,
  server_version TEXT,
  status TEXT NOT NULL CHECK (status IN ('ok', 'corrupted', 'missing'))
);
CREATE INDEX IF NOT EXISTS idx_backups_created ON backups (created_at);

CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY,
  op_id TEXT REFERENCES operations (id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK (kind IN ('dryrun', 'verification', 'compare')),
  result TEXT,
  plan_hash TEXT,
  json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reports_op ON reports (op_id);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL
);
`;
