import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAdminServer } from '../src/server.mts';
import { createServiceLifecycle, parseShutdownTimeout } from '../src/operations';
import { ConfigRepository } from '../src/storage/config-repository';
import { DatabaseManager } from '../src/storage/database';
import type { RuntimeConfiguration } from '../src/config/runtime';

const directories: string[] = [];
const servers: ReturnType<typeof createAdminServer>[] = [];
const configuration: RuntimeConfiguration = {
  companies: { greenhouse: [{ name: 'NXP', token: 'nxp' }], lever: [], ashby: [] },
  filters: { required: ['firmware'], bonus: ['rtos'], excluded: ['sales'] },
};

function credential(): string {
  return 'scrypt$16384$8$1$YWRtaW4tdGVzdC1zYWx0$8oDqY0m6s2z+CDY2uhsPKhKxK3r3K+oKpV2YRJdldHI=';
}

async function listen(server: ReturnType<typeof createAdminServer>): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('server did not bind');
  return `http://127.0.0.1:${address.port}`;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  directories.splice(0).forEach((directory) => rmSync(directory, { force: true, recursive: true }));
});

describe('container operational lifecycle', () => {
  it('keeps the persisted revision ready after restart while an empty state is unhealthy', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'job-monitor-ops-'));
    directories.push(directory);
    const databasePath = join(directory, 'jobs.db');
    const firstDatabase = new DatabaseManager(databasePath);
    const firstStore = new ConfigRepository(firstDatabase);
    expect(firstStore.bootstrap(configuration).revision?.id).toBe(1);
    firstDatabase.close();

    const database = new DatabaseManager(databasePath);
    const store = new ConfigRepository(database);
    const lifecycle = createServiceLifecycle({ configuration: store, database, scheduler: { stop() {} }, server: { close(callback) { callback(); } } });
    const server = createAdminServer({ configuration: store, database, credentialHash: credential(), readiness: lifecycle.ready });
    servers.push(server);
    const base = await listen(server);

    expect(store.history()).toHaveLength(1);
    expect((await fetch(`${base}/health/ready`)).status).toBe(200);

    const emptyDatabase = new DatabaseManager(join(directory, 'empty.db'));
    const emptyStore = new ConfigRepository(emptyDatabase);
    const emptyLifecycle = createServiceLifecycle({ configuration: emptyStore, database: emptyDatabase, scheduler: { stop() {} }, server: { close(callback) { callback(); } } });
    const emptyServer = createAdminServer({ configuration: emptyStore, database: emptyDatabase, credentialHash: credential(), readiness: emptyLifecycle.ready });
    servers.push(emptyServer);
    const emptyBase = await listen(emptyServer);
    expect((await fetch(`${emptyBase}/health/ready`)).status).toBe(503);
  });

  it('marks readiness unavailable before draining and closes the database after the server', async () => {
    const events: string[] = [];
    const lifecycle = createServiceLifecycle({
      configuration: { status: () => ({ ok: true, ready: true, code: 'OK' }) },
      database: { isHealthy: () => true, close: () => events.push('database-close') },
      scheduler: { stop: () => events.push('scheduler-stop'), drain: async () => events.push('scheduler-drain') },
      server: { close: (callback) => { events.push('server-drain'); callback(); } },
    });

    expect(lifecycle.ready()).toBe(true);
    expect(await lifecycle.shutdown()).toBe(0);
    expect(lifecycle.ready()).toBe(false);
    expect(events).toEqual(['scheduler-stop', 'scheduler-drain', 'server-drain', 'database-close']);
  });

  it('returns a nonzero result when draining exceeds the configured timeout', async () => {
    const lifecycle = createServiceLifecycle({
      configuration: { status: () => ({ ok: true, ready: true, code: 'OK' }) },
      database: { isHealthy: () => true, close() {} },
      scheduler: { stop() {} },
      server: { close() {} },
      shutdownTimeoutMs: 5,
    });

    expect(await lifecycle.shutdown()).toBe(1);
  });

  it.each([
    ['non-numeric', 'not-a-number'],
    ['zero', '0'],
    ['negative', '-1'],
  ])('rejects a %s shutdown timeout before lifecycle startup', (_label, value) => {
    expect(() => parseShutdownTimeout(value)).toThrow('SHUTDOWN_TIMEOUT_MS must be a positive finite number');
  });

  it('uses the default shutdown timeout when it is omitted', () => {
    expect(parseShutdownTimeout(undefined)).toBe(15_000);
  });

  it('rejects invalid lifecycle timeout configuration', () => {
    expect(() => createServiceLifecycle({
      configuration: { status: () => ({ ok: true }) },
      database: { isHealthy: () => true, close() {} },
      scheduler: { stop() {} },
      server: { close() {} },
      shutdownTimeoutMs: Number.NaN,
    })).toThrow('SHUTDOWN_TIMEOUT_MS must be a positive finite number');
  });

  it('declares a non-root private Docker runtime with persistent data and distinct health checks', () => {
    const dockerfile = readFileSync(join(process.cwd(), 'Dockerfile'), 'utf8');
    const compose = readFileSync(join(process.cwd(), 'compose.yaml'), 'utf8');

    expect(dockerfile).toMatch(/^USER node$/m);
    expect(compose).toContain('127.0.0.1:3000:3000');
    expect(compose).toContain('job-monitor-data:/app/data');
    expect(compose).toContain('/health/live');
    expect(compose).toContain('/health/ready');
  });
});
