import { createHash } from 'crypto';
import { validateRuntimeConfiguration } from '../admin/validation';
import type { RuntimeConfiguration } from '../config/runtime';
import { DatabaseManager } from './database';

const RESULT = { OK: 'OK', INVALID_CONFIG: 'INVALID_CONFIG', STALE_REVISION: 'STALE_REVISION', REVISION_NOT_FOUND: 'REVISION_NOT_FOUND', INVALID_PERSISTED_CONFIG: 'INVALID_PERSISTED_CONFIG', CONFIGURATION_UNAVAILABLE: 'CONFIGURATION_UNAVAILABLE' } as const;
type ResultCode = (typeof RESULT)[keyof typeof RESULT];
type RevisionRow = { id: number; payload_json: string; checksum: string; operation: string; actor: string; request_id: string | null; restored_from_revision_id: number | null; created_at: string };
type StateRow = { active_revision_id: number | null; head_revision_id: number | null; pending_revision_id: number | null };

export interface ConfigRevision { id: number; payload: RuntimeConfiguration; operation: string; actor: string; requestId: string | null; restoredFromRevisionId: number | null; createdAt: string; }
export interface ConfigurationResult { ok: boolean; ready: boolean; code: ResultCode; revision?: ConfigRevision; source?: string; errors?: string[]; }
export interface ConfigurationState { activeRevisionId: number | null; headRevisionId: number | null; pendingRevisionId: number | null; }

export class ConfigRepository {
  constructor(private readonly manager: DatabaseManager) {}
  history(): ConfigRevision[] { return (this.manager.getDatabase().prepare('SELECT * FROM config_revisions ORDER BY id').all() as RevisionRow[]).map((row) => this.toRevision(row)); }
  state(): ConfigurationState { const row = this.manager.getDatabase().prepare('SELECT active_revision_id, head_revision_id, pending_revision_id FROM config_state WHERE id = 1').get() as StateRow | undefined; return { activeRevisionId: row?.active_revision_id ?? null, headRevisionId: row?.head_revision_id ?? null, pendingRevisionId: row?.pending_revision_id ?? null }; }
  status(): ConfigurationResult { const state = this.state(); if (!state.headRevisionId || !state.activeRevisionId) return this.failure(this.history().length ? RESULT.INVALID_PERSISTED_CONFIG : RESULT.CONFIGURATION_UNAVAILABLE); try { return this.success(this.revision(state.activeRevisionId), 'persisted'); } catch { return this.failure(RESULT.INVALID_PERSISTED_CONFIG); } }
  activatePending(): ConfigurationResult {
    const db = this.manager.getDatabase();
    let transactionOpen = false;
    try {
      db.exec('BEGIN IMMEDIATE');
      transactionOpen = true;
      const state = this.state();
      if (!state.activeRevisionId) throw new Error('active configuration unavailable');
      const revision = this.revision(state.pendingRevisionId ?? state.activeRevisionId);
      if (state.pendingRevisionId) db.prepare('UPDATE config_state SET active_revision_id = ?, pending_revision_id = NULL WHERE id = 1').run(revision.id);
      db.exec('COMMIT');
      return this.success(revision, 'activated');
    } catch {
      if (transactionOpen) {
        try { db.exec('ROLLBACK'); } catch { /* Preserve the original deterministic failure. */ }
      }
      return this.failure(RESULT.INVALID_PERSISTED_CONFIG);
    }
  }
  bootstrap(yaml: RuntimeConfiguration): ConfigurationResult { const existing = this.status(); if (existing.ok || existing.code === RESULT.INVALID_PERSISTED_CONFIG) return existing; return this.write(yaml, null, 'bootstrap', null, true); }
  save(payload: RuntimeConfiguration, expectedHeadRevisionId: number, actor = 'system', requestId: string | null = null): ConfigurationResult { return this.write(payload, expectedHeadRevisionId, actor, requestId, false); }
  restore(revisionId: number, expectedHeadRevisionId: number, actor = 'system', requestId: string | null = null): ConfigurationResult { const revision = this.manager.getDatabase().prepare('SELECT * FROM config_revisions WHERE id = ?').get(revisionId) as RevisionRow | undefined; if (!revision) return this.failure(RESULT.REVISION_NOT_FOUND); try { return this.write(this.toRevision(revision).payload, expectedHeadRevisionId, actor, requestId, false, revisionId); } catch { return this.failure(RESULT.INVALID_PERSISTED_CONFIG); } }
  private write(payload: RuntimeConfiguration, expected: number | null, actor: string, requestId: string | null, bootstrap: boolean, restoredFrom: number | null = null): ConfigurationResult {
    const errors = validateRuntimeConfiguration(payload); if (errors.length) return this.failure(RESULT.INVALID_CONFIG, errors);
    const db = this.manager.getDatabase(); db.exec('BEGIN IMMEDIATE');
    try { const state = this.state(); if (!bootstrap && state.headRevisionId !== expected) { db.exec('ROLLBACK'); return this.failure(RESULT.STALE_REVISION); }
      const json = JSON.stringify(payload); const id = (db.prepare('INSERT INTO config_revisions (payload_json, checksum, operation, actor, request_id, restored_from_revision_id) VALUES (?, ?, ?, ?, ?, ?)').run(json, this.hash(json), restoredFrom ? 'restore' : bootstrap ? 'bootstrap' : 'save', actor, requestId, restoredFrom).lastInsertRowid as number);
      if (bootstrap) db.prepare('INSERT INTO config_state (id, active_revision_id, head_revision_id, pending_revision_id) VALUES (1, ?, ?, NULL)').run(id, id); else db.prepare('UPDATE config_state SET head_revision_id = ?, pending_revision_id = ? WHERE id = 1').run(id, id); db.exec('COMMIT'); return this.success(this.revision(id), bootstrap ? 'bootstrap' : 'persisted');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  private revision(id: number): ConfigRevision { const row = this.manager.getDatabase().prepare('SELECT * FROM config_revisions WHERE id = ?').get(id) as RevisionRow | undefined; if (!row) throw new Error('revision unavailable'); return this.toRevision(row); }
  private toRevision(row: RevisionRow): ConfigRevision { const payload: unknown = JSON.parse(row.payload_json); if (this.hash(row.payload_json) !== row.checksum || validateRuntimeConfiguration(payload).length) throw new Error('invalid persisted configuration'); return { id: row.id, payload: payload as RuntimeConfiguration, operation: row.operation, actor: row.actor, requestId: row.request_id, restoredFromRevisionId: row.restored_from_revision_id, createdAt: row.created_at }; }
  private hash(value: string): string { return createHash('sha256').update(value).digest('hex'); }
  private success(revision: ConfigRevision, source: string): ConfigurationResult { return { ok: true, ready: true, code: RESULT.OK, revision, source }; }
  private failure(code: ResultCode, errors?: string[]): ConfigurationResult { return { ok: false, ready: false, code, errors }; }
}
