import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { RuntimeConfiguration } from '../src/config/runtime';
import type { INotificationService } from '../src/notifications/types';
import type { Pipeline } from '../src/pipeline';
import type { RawJob } from '../src/scrapers/types';
import { Scheduler, type CycleRuntime } from '../src/scheduler';
import { createServiceLifecycle } from '../src/operations';
import { ConfigRepository } from '../src/storage/config-repository';
import { DatabaseManager } from '../src/storage/database';
import type { IJobRepository } from '../src/storage/types';

const cronMock = vi.hoisted(() => ({ callbacks: [] as Array<() => void> }));

vi.mock('node-cron', () => ({
  default: {
    schedule: (_expression: string, callback: () => void) => {
      cronMock.callbacks.push(callback);
      return { stop() {} };
    },
  },
}));

const directories: string[] = [];
const managers: DatabaseManager[] = [];

const configuration = (token: string): RuntimeConfiguration => ({
  companies: { greenhouse: [{ name: 'NXP', token }], lever: [], ashby: [] },
  filters: { required: ['firmware'], bonus: ['rtos'], excluded: ['sales'] },
});

const notifier: INotificationService = {
  send: async () => true,
  sendRaw: async () => true,
};

const repository: IJobRepository = {
  save: async () => undefined,
  seenExists: async () => false,
  markSeen: async () => undefined,
  getRecentJobs: async () => [],
  cleanup: async () => 0,
};

const pipeline = { process: async () => [] } as unknown as Pipeline;

function open(): ConfigRepository {
  const directory = mkdtempSync(join(tmpdir(), 'job-monitor-scheduler-'));
  directories.push(directory);
  const manager = new DatabaseManager(join(directory, 'jobs.db'));
  managers.push(manager);
  return new ConfigRepository(manager);
}

function createScheduler(store: ConfigRepository, fetch: () => Promise<RawJob[]> = async () => []): [Scheduler, string[]] {
  const snapshots: string[] = [];
  const scheduler = new Scheduler(
    [],
    pipeline,
    notifier,
    repository,
    { ats: '* * * * *', rss: '* * * * *', cleanup: '* * * * *' },
    90,
    {
      configuration: store,
      createRuntime: (snapshot): CycleRuntime => {
        snapshots.push(snapshot.companies.greenhouse[0].token);
        return {
          scrapers: [{ name: 'greenhouse', fetch }],
          pipeline,
        };
      },
    }
  );
  return [scheduler, snapshots];
}

afterEach(() => {
  cronMock.callbacks.splice(0);
  managers.splice(0).forEach((manager) => manager.close());
  directories.splice(0).forEach((directory) => rmSync(directory, { force: true, recursive: true }));
});

describe('scheduler configuration activation', () => {
  it('keeps a saved revision pending and its in-flight cycle on the original snapshot', async () => {
    const store = open();
    const initial = store.bootstrap(configuration('initial')).revision!;
    let releaseFetch: (() => void) | undefined;
    const fetchStarted = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    const [scheduler, snapshots] = createScheduler(store, async () => {
      await fetchStarted;
      return [];
    });

    const cycle = scheduler.runNow('ats');
    await Promise.resolve();
    const saved = store.save(configuration('pending'), initial.id).revision!;

    expect(store.state()).toMatchObject({ activeRevisionId: initial.id, pendingRevisionId: saved.id });
    expect(snapshots).toEqual(['initial']);
    releaseFetch!();
    await cycle;
    expect(snapshots).toEqual(['initial']);
  });

  it('does not activate pending configuration while another cycle is active', async () => {
    const store = open();
    const initial = store.bootstrap(configuration('initial')).revision!;
    let releaseFetch: (() => void) | undefined;
    const fetchStarted = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    const [scheduler, snapshots] = createScheduler(store, async () => {
      await fetchStarted;
      return [];
    });

    const atsCycle = scheduler.runNow('ats');
    await Promise.resolve();
    const pending = store.save(configuration('pending'), initial.id).revision!;
    await scheduler.runNow('rss');

    expect(snapshots).toEqual(['initial', 'initial']);
    expect(store.state()).toMatchObject({ activeRevisionId: initial.id, pendingRevisionId: pending.id });
    releaseFetch!();
    await atsCycle;
  });

  it('activates the pending revision only when the following cycle is admitted idle', async () => {
    const store = open();
    const initial = store.bootstrap(configuration('initial')).revision!;
    const [scheduler, snapshots] = createScheduler(store);
    const pending = store.save(configuration('pending'), initial.id).revision!;

    expect(snapshots).toEqual([]);
    await scheduler.runNow('ats');

    expect(snapshots).toEqual(['pending']);
    expect(store.state()).toMatchObject({ activeRevisionId: pending.id, pendingRevisionId: null });
  });

  it('reports activation failure without switching active or pending state', async () => {
    const store = open();
    const initial = store.bootstrap(configuration('initial')).revision!;
    const pending = store.save(configuration('pending'), initial.id).revision!;
    const manager = managers[0];
    manager.getDatabase().exec("DROP TRIGGER config_revisions_immutable; UPDATE config_revisions SET payload_json = '{}' WHERE id = 2");
    const [scheduler, snapshots] = createScheduler(store);

    await expect(scheduler.runNow('ats')).rejects.toThrow('Configuration activation failed: INVALID_PERSISTED_CONFIG');
    expect(snapshots).toEqual([]);
    expect(store.state()).toMatchObject({ activeRevisionId: initial.id, pendingRevisionId: pending.id });
  });

  it('drains an active scheduled cleanup before lifecycle closes the database', async () => {
    let releaseCleanup: (() => void) | undefined;
    const cleanupStarted = new Promise<void>((resolve) => {
      releaseCleanup = resolve;
    });
    let resolveCleanup: (() => void) | undefined;
    const cleanupFinished = new Promise<void>((resolve) => {
      resolveCleanup = resolve;
    });
    const cleanupRepository: IJobRepository = {
      ...repository,
      cleanup: async () => {
        releaseCleanup?.();
        await cleanupFinished;
        return 0;
      },
    };
    const store = open();
    store.bootstrap(configuration('initial'));
    const scheduler = new Scheduler([], pipeline, notifier, cleanupRepository, { ats: '* * * * *', rss: '* * * * *', cleanup: '* * * * *' }, 90, {
      configuration: store,
      createRuntime: () => ({ scrapers: [], pipeline }),
    });
    const events: string[] = [];
    const lifecycle = createServiceLifecycle({
      configuration: store,
      database: { isHealthy: () => true, close: () => events.push('database-close') },
      scheduler,
      server: { close: (callback) => { events.push('server-close'); callback(); } },
    });

    scheduler.start();
    cronMock.callbacks[2]();
    await cleanupStarted;
    const shutdown = lifecycle.shutdown();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(events).toEqual([]);
    resolveCleanup?.();
    expect(await shutdown).toBe(0);
    expect(events).toEqual(['server-close', 'database-close']);
  });

  it('settles a rejected scheduled cleanup before lifecycle closes resources', async () => {
    let rejectCleanup: ((error: Error) => void) | undefined;
    let cleanupStarted: (() => void) | undefined;
    const cleanupRepository: IJobRepository = {
      ...repository,
      cleanup: () => new Promise<number>((_resolve, reject) => {
        cleanupStarted?.();
        rejectCleanup = reject;
      }),
    };
    const store = open();
    store.bootstrap(configuration('initial'));
    const scheduler = new Scheduler([], pipeline, notifier, cleanupRepository, { ats: '* * * * *', rss: '* * * * *', cleanup: '* * * * *' }, 90);
    const events: string[] = [];
    const lifecycle = createServiceLifecycle({
      configuration: store,
      database: { isHealthy: () => true, close: () => events.push('database-close') },
      scheduler,
      server: { close: (callback) => { events.push('server-close'); callback(); } },
    });
    const started = new Promise<void>((resolve) => { cleanupStarted = resolve; });

    scheduler.start();
    cronMock.callbacks[2]();
    await started;
    const shutdown = lifecycle.shutdown();
    rejectCleanup!(new Error('cleanup failed'));

    await expect(shutdown).resolves.toBe(0);
    expect(events).toEqual(['server-close', 'database-close']);
  });
});
