import { afterEach, describe, expect, it } from 'vitest';
import { scryptSync } from 'crypto';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { RuntimeConfiguration } from '../src/config/runtime';
import { createAdminServer } from '../src/server.mts';
import { ConfigRepository } from '../src/storage/config-repository';
import { DatabaseManager } from '../src/storage/database';

const directories: string[] = [];
const servers: ReturnType<typeof createAdminServer>[] = [];
const sample = (token = 'initial'): RuntimeConfiguration => ({ companies: { greenhouse: [{ name: 'NXP', token }], lever: [], ashby: [] }, filters: { required: ['firmware'], bonus: ['rtos'], excluded: ['sales'] } });
const credential = (password = 'correct horse battery staple'): string => {
  const salt = Buffer.from('admin-test-salt');
  const hash = scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1, maxmem: 32 * 1024 * 1024 });
  return `scrypt$16384$8$1$${salt.toString('base64')}$${hash.toString('base64')}`;
};

async function fixture(clock?: { now(): number }): Promise<{ base: string; store: ConfigRepository }> {
  const directory = mkdtempSync(join(tmpdir(), 'job-monitor-admin-'));
  directories.push(directory);
  const database = new DatabaseManager(join(directory, 'jobs.db'));
  const store = new ConfigRepository(database);
  store.bootstrap(sample());
  const server = createAdminServer({ configuration: store, database, credentialHash: credential(), allowedOrigin: 'http://admin.test', clock });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('server did not bind');
  return { base: `http://127.0.0.1:${address.port}`, store };
}

async function request(base: string, path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${base}${path}`, { ...init, headers: { 'content-type': 'application/json', ...(init.headers ?? {}) } });
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  directories.splice(0).forEach((directory) => rmSync(directory, { force: true, recursive: true }));
});

describe('admin HTTP security contract', () => {
  it('rejects unauthenticated, traversal, GET mutation, and forged CSRF requests without writes', async () => {
    const { base, store } = await fixture();
    const before = store.history().length;
    expect((await request(base, '/admin/config')).status).toBe(401);
    expect((await request(base, '/admin/%2e%2e/config')).status).toBe(404);
    expect((await request(base, '/admin/config', { method: 'GET', headers: { cookie: 'admin_session=forged' } })).status).toBe(401);
    const login = await request(base, '/admin/login', { method: 'POST', body: JSON.stringify({ password: 'correct horse battery staple' }) });
    const cookies = login.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ');
    expect(login.status).toBe(204);
    expect((await request(base, '/admin/restore/1', { headers: { cookie: cookies } })).status).toBe(405);
    expect((await request(base, '/admin/vacancies', { headers: { cookie: cookies } })).status).toBe(404);
    expect((await request(base, '/admin/config', { method: 'POST', headers: { cookie: cookies, origin: 'http://forged.test' }, body: JSON.stringify({}) })).status).toBe(403);
    expect(store.history()).toHaveLength(before);
  });

  it('throttles failures, expires and revokes sessions, and only returns redacted config/history contracts', async () => {
    const { base, store } = await fixture();
    for (let index = 0; index < 5; index += 1) expect((await request(base, '/admin/login', { method: 'POST', body: JSON.stringify({ password: 'wrong' }) })).status).toBe(401);
    expect((await request(base, '/admin/login', { method: 'POST', body: JSON.stringify({ password: 'wrong' }) })).status).toBe(429);
    const second = await fixture();
    const login = await request(second.base, '/admin/login', { method: 'POST', headers: { 'x-forwarded-for': 'other-client' }, body: JSON.stringify({ password: 'correct horse battery staple' }) });
    const cookies = login.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ');
    const csrf = cookies.split('; ').find((value) => value.startsWith('admin_csrf='))!.split('=')[1];
    const config = await request(second.base, '/admin/config', { headers: { cookie: cookies } });
    expect(config.status).toBe(200);
    const configuration = JSON.stringify(await config.json());
    expect(configuration).toContain('"token":"initial"');
    expect(configuration).not.toMatch(/password|telegram|csrf|cookie|secret/i);
    expect((await request(second.base, '/admin/logout', { method: 'POST', headers: { cookie: cookies, origin: 'http://admin.test', 'x-csrf-token': csrf } })).status).toBe(204);
    expect((await request(second.base, '/admin/history', { headers: { cookie: cookies } })).status).toBe(401);
    expect(second.store.history()).toHaveLength(store.history().length);
  });

  it('validates falsy matchAll values at HTTP input and supports optimistic save and restore contracts', async () => {
    const { base, store } = await fixture();
    const login = await request(base, '/admin/login', { method: 'POST', body: JSON.stringify({ password: 'correct horse battery staple' }) });
    const cookies = login.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ');
    const csrf = cookies.split('; ').find((value) => value.startsWith('admin_csrf='))!.split('=')[1];
    const headers = { cookie: cookies, origin: 'http://admin.test', 'x-csrf-token': csrf };
    const initial = store.state().headRevisionId!;
    const invalid = sample('invalid');
    invalid.filters.matchAll = false as unknown as string[][];
    expect((await request(base, '/admin/config', { method: 'PUT', headers, body: JSON.stringify({ expectedHeadRevisionId: initial, payload: invalid }) })).status).toBe(422);
    const saved = await request(base, '/admin/config', { method: 'PUT', headers, body: JSON.stringify({ expectedHeadRevisionId: initial, payload: sample('saved') }) });
    expect(saved.status).toBe(201);
    const revision = (await saved.json() as { revision: { id: number } }).revision.id;
    expect((await request(base, `/admin/restore/${initial}`, { method: 'POST', headers, body: JSON.stringify({ expectedHeadRevisionId: revision }) })).status).toBe(201);
    expect((await request(base, '/admin/history', { headers: { cookie: cookies } })).status).toBe(200);
    expect(store.history()).toHaveLength(3);
  });

  it('expires an idle session through the deterministic server clock seam', async () => {
    let now = 0;
    const { base } = await fixture({ now: () => now });
    const login = await request(base, '/admin/login', { method: 'POST', body: JSON.stringify({ password: 'correct horse battery staple' }) });
    const cookies = login.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ');
    now += 30 * 60 * 1000;
    expect((await request(base, '/admin/config', { headers: { cookie: cookies } })).status).toBe(401);
  });
});
