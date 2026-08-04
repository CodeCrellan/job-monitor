import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { existsSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { loadBootstrapConfiguration } from '../src/config/runtime';
import { DatabaseManager } from '../src/storage/database';
import { ConfigRepository } from '../src/storage/config-repository';
import type { RuntimeConfiguration } from '../src/config/runtime';

const dirs: string[] = [];
const sample = (token = 'nxp'): RuntimeConfiguration => ({
  companies: { greenhouse: [{ name: 'NXP', token }], lever: [], ashby: [] },
  filters: { required: ['firmware'], bonus: ['rtos'], excluded: ['sales'] },
});
const open = (): [DatabaseManager, ConfigRepository, string] => {
  const dir = mkdtempSync(join(tmpdir(), 'job-monitor-config-'));
  dirs.push(dir);
  const manager = new DatabaseManager(join(dir, 'jobs.db'));
  return [manager, new ConfigRepository(manager), dir];
};

afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { force: true, recursive: true })));

describe('configuration revisions', () => {
  it('loads the checked-in matchAll bootstrap filter groups', () => {
    const configuration = loadBootstrapConfiguration(resolve(__dirname, '..', 'config'));

    expect(configuration.filters.matchAll).toEqual([['CAN', 'UDS', 'CAN bus', 'CAN FD']]);
  });

  it('bootstraps YAML once and later gives persisted history precedence', () => {
    const [manager, repository, dir] = open();
    const bootstrap = repository.bootstrap(sample());
    expect(bootstrap.ok && bootstrap.source).toBe('bootstrap');
    const saved = repository.save(sample('persisted'), bootstrap.revision!.id);
    expect(saved.ok).toBe(true);
    manager.close();

    const restarted = new ConfigRepository(new DatabaseManager(join(dir, 'jobs.db')));
    const result = restarted.bootstrap(sample('ignored-yaml'));
    expect(result.ok && result.source).toBe('persisted');
    expect(result.revision!.payload.companies.greenhouse[0].token).toBe('nxp');
    expect(restarted.history()).toHaveLength(2);
  });

  it('rejects invalid and stale writes without changing immutable history', () => {
    const [manager, repository] = open();
    const initial = repository.bootstrap(sample()).revision!;
    expect(repository.save({ ...sample(), companies: { greenhouse: [], lever: [], ashby: [] } }, initial.id)).toMatchObject({ ok: false, code: 'INVALID_CONFIG' });
    const saved = repository.save(sample('new'), initial.id);
    expect(saved.ok).toBe(true);
    expect(repository.save(sample('stale'), initial.id)).toMatchObject({ ok: false, code: 'STALE_REVISION' });
    expect(repository.history()).toHaveLength(2);
    expect(() => manager.getDatabase().prepare("UPDATE config_revisions SET operation = 'changed' WHERE id = 1").run()).toThrow();
  });

  it('records restore lineage and leaves state unchanged for an unavailable revision', () => {
    const [, repository] = open();
    const initial = repository.bootstrap(sample()).revision!;
    const saved = repository.save(sample('next'), initial.id).revision!;
    const restored = repository.restore(initial.id, saved.id);
    expect(restored.ok && restored.revision!.restoredFromRevisionId).toBe(initial.id);
    const failed = repository.restore(999, restored.revision!.id);
    expect(failed).toMatchObject({ ok: false, code: 'REVISION_NOT_FOUND' });
    expect(repository.state().headRevisionId).toBe(restored.revision!.id);
  });

  it('rejects a corrupt active revision when a valid revision is pending', () => {
    const [manager, repository] = open();
    const active = repository.bootstrap(sample()).revision!;
    repository.save(sample('pending'), active.id);
    manager.getDatabase().exec("DROP TRIGGER config_revisions_immutable; UPDATE config_revisions SET payload_json = '{}' WHERE id = 1");
    expect(repository.status()).toMatchObject({ ready: false, code: 'INVALID_PERSISTED_CONFIG' });
  });

  it('backs up legacy storage, migrates with WAL, detects invalid persisted state, and survives restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'job-monitor-config-'));
    dirs.push(dir);
    const path = join(dir, 'jobs.db');
    new Database(path).exec('CREATE TABLE jobs (id TEXT PRIMARY KEY, title TEXT NOT NULL, company TEXT NOT NULL, location TEXT, description TEXT, url TEXT NOT NULL, apply_url TEXT, source TEXT NOT NULL, source_id TEXT, posted_date DATETIME, created_at DATETIME, keywords_matched TEXT); CREATE TABLE seen_jobs (hash TEXT PRIMARY KEY, job_id TEXT NOT NULL, created_at DATETIME)');
    const manager = new DatabaseManager(path);
    const repository = new ConfigRepository(manager);
    const revision = repository.bootstrap(sample()).revision!;
    expect(existsSync(`${path}.pre-migration.bak`)).toBe(true);
    expect(manager.getDatabase().pragma('journal_mode', { simple: true })).toBe('wal');
    manager.close();
    const raw = new Database(path);
    raw.exec('DROP TRIGGER config_revisions_immutable; UPDATE config_revisions SET payload_json = \'{}\' WHERE id = 1');
    raw.close();
    const restarted = new ConfigRepository(new DatabaseManager(path));
    expect(restarted.status()).toMatchObject({ ready: false, code: 'INVALID_PERSISTED_CONFIG' });
    expect(revision.id).toBe(1);
  });
});
