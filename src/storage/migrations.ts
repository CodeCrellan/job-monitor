import Database from 'better-sqlite3';
import { copyFileSync, existsSync } from 'fs';

const VERSION = 2;
const SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS config_revisions (id INTEGER PRIMARY KEY AUTOINCREMENT, payload_json TEXT NOT NULL, checksum TEXT NOT NULL, operation TEXT NOT NULL, actor TEXT NOT NULL, request_id TEXT, restored_from_revision_id INTEGER REFERENCES config_revisions(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS config_state (id INTEGER PRIMARY KEY CHECK (id = 1), active_revision_id INTEGER REFERENCES config_revisions(id), head_revision_id INTEGER REFERENCES config_revisions(id), pending_revision_id INTEGER REFERENCES config_revisions(id));
CREATE TRIGGER IF NOT EXISTS config_revisions_immutable BEFORE UPDATE ON config_revisions BEGIN SELECT RAISE(ABORT, 'config revisions are immutable'); END;
CREATE TRIGGER IF NOT EXISTS config_revisions_no_delete BEFORE DELETE ON config_revisions BEGIN SELECT RAISE(ABORT, 'config revisions are immutable'); END;
CREATE TABLE IF NOT EXISTS admin_sessions (token_hash TEXT PRIMARY KEY, csrf_hash TEXT NOT NULL, credential_fingerprint TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, revoked_at INTEGER);
CREATE TABLE IF NOT EXISTS login_attempts (key_hash TEXT PRIMARY KEY, window_started_at INTEGER NOT NULL, failures INTEGER NOT NULL, blocked_until INTEGER);`;

export function backupBeforeMigration(db: Database.Database, path: string): void {
  if (path === ':memory:' || !existsSync(path) || existsSync(`${path}.pre-migration.bak`)) return;
  const migration = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!migration) { db.pragma('wal_checkpoint(TRUNCATE)'); copyFileSync(path, `${path}.pre-migration.bak`); }
}

export function runMigrations(db: Database.Database): void {
  db.exec(SQL);
  db.prepare('INSERT OR IGNORE INTO schema_migrations (version) VALUES (?)').run(VERSION);
}
