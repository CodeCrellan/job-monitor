import { afterEach, describe, expect, it } from 'vitest';
import { scryptSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RuntimeConfiguration } from '../src/config/runtime';
import { createAdminServer } from '../src/server.mts';
import { ConfigRepository } from '../src/storage/config-repository';
import { DatabaseManager } from '../src/storage/database';

const directories: string[] = [];
const servers: ReturnType<typeof createAdminServer>[] = [];
const sample = (token = 'initial'): RuntimeConfiguration => ({ companies: { greenhouse: [{ name: 'NXP', token }], lever: [], ashby: [] }, filters: { required: ['firmware'], bonus: ['rtos'], excluded: ['sales'], matchAll: [['embedded', 'linux']], experience: { enabled: true, maxYears: 5 }, location: { enabled: true, userCountry: 'MX', allowRemote: true, allowVisaSponsorship: false } } });
const credential = (): string => { const salt = Buffer.from('admin-pages-salt'); const digest = scryptSync('correct horse battery staple', salt, 32, { N: 16384, r: 8, p: 1, maxmem: 32 * 1024 * 1024 }); return `scrypt$16384$8$1$${salt.toString('base64')}$${digest.toString('base64')}`; };

async function fixture(): Promise<{ base: string; store: ConfigRepository }> {
  const directory = mkdtempSync(join(tmpdir(), 'job-monitor-pages-')); directories.push(directory);
  const database = new DatabaseManager(join(directory, 'jobs.db')); const store = new ConfigRepository(database); store.bootstrap(sample());
  const server = createAdminServer({ configuration: store, database, credentialHash: credential(), allowedOrigin: 'http://admin.test' }); servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve)); const address = server.address();
  if (!address || typeof address === 'string') throw new Error('server did not bind'); return { base: `http://127.0.0.1:${address.port}`, store };
}

async function request(base: string, path: string, init: RequestInit = {}): Promise<Response> { return fetch(`${base}${path}`, { redirect: 'manual', ...init, headers: { accept: 'text/html', ...(init.headers ?? {}) } }); }
async function login(base: string): Promise<string> { const response = await request(base, '/admin/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ password: 'correct horse battery staple' }) }); expect(response.status).toBe(303); return response.headers.getSetCookie().map((value) => value.split(';')[0]).join('; '); }

afterEach(async () => { await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve())))); directories.splice(0).forEach((directory) => rmSync(directory, { force: true, recursive: true })); });

describe('admin SSR pages', () => {
  it('rejects an invalid deployment credential hash before the SSR host starts', () => {
    const directory = mkdtempSync(join(tmpdir(), 'job-monitor-invalid-hash-')); directories.push(directory);
    const database = new DatabaseManager(join(directory, 'jobs.db')); const store = new ConfigRepository(database); store.bootstrap(sample());
    expect(() => createAdminServer({ configuration: store, database, credentialHash: 'not-a-scrypt-hash' })).toThrow('ADMIN_PASSWORD_HASH_FILE must contain a valid scrypt credential hash');
  });

  it('renders a generic login failure and an authenticated accessible configuration editor without editable secrets', async () => {
    const { base } = await fixture();
    const rejected = await request(base, '/admin/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ password: 'wrong' }) });
    expect(await rejected.text()).toContain('Login failed. Check your credentials and try again.');
    const page = await request(base, '/admin', { headers: { cookie: await login(base) } }); const html = await page.text();
    expect(page.status).toBe(200); expect(html).toContain('<h1>Configuration</h1>'); expect(html).toContain('name="greenhouse"'); expect(html).toContain('name="required"'); expect(html).toContain('aria-describedby="configuration-help"'); expect(html).toContain('Review latest'); expect(html).toContain('button:hover,.button:hover{background:#12120f;border-color:#c5c9c5}'); expect(html).not.toMatch(/telegram|password|secret/i);
  });

  it('returns SSR validation and stale-conflict states while preserving submitted fields', async () => {
    const { base, store } = await fixture(); const cookies = await login(base); const head = store.state().headRevisionId!; const csrf = cookies.split('; ').find((value) => value.startsWith('admin_csrf='))!.split('=')[1];
    const invalid = await request(base, '/admin', { method: 'POST', headers: { cookie: cookies, origin: 'http://admin.test', 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ csrf, expectedHeadRevisionId: String(head), greenhouse: 'bad id', lever: '', ashby: '', required: 'firmware', bonus: 'rtos', excluded: 'sales' }) });
    const invalidHtml = await invalid.text(); expect(invalid.status).toBe(422); expect(invalidHtml).toContain('Correct the highlighted fields'); expect(invalidHtml).toContain('>bad id</textarea>');
    store.save(sample('newer'), head); const stale = await request(base, '/admin', { method: 'POST', headers: { cookie: cookies, origin: 'http://admin.test', 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ csrf, expectedHeadRevisionId: String(head), greenhouse: 'NXP:saved', lever: '', ashby: '', required: 'firmware', bonus: 'rtos', excluded: 'sales' }) });
    const staleHtml = await stale.text(); expect(stale.status).toBe(409); expect(staleHtml).toContain('Configuration changed in another session'); expect(staleHtml).toContain('>NXP:saved</textarea>'); expect(staleHtml).toContain('Retry save');
  });

  it('preserves server-side optional filters across an SSR save', async () => {
    const { base, store } = await fixture(); const cookies = await login(base); const csrf = cookies.split('; ').find((value) => value.startsWith('admin_csrf='))!.split('=')[1]; const response = await request(base, '/admin', { method: 'POST', headers: { cookie: cookies, origin: 'http://admin.test', 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ csrf, expectedHeadRevisionId: String(store.state().headRevisionId), greenhouse: 'NXP:edited', lever: '', ashby: '', required: 'edited', bonus: 'bonus', excluded: 'excluded', matchAll: 'forged', experience: 'forged', location: 'forged' }) });
    expect(response.status).toBe(303); expect(store.history().at(-1)!.payload.filters).toMatchObject({ matchAll: [['embedded', 'linux']], experience: { enabled: true, maxYears: 5 }, location: { enabled: true, userCountry: 'MX', allowRemote: true, allowVisaSponsorship: false } });
  });

  it('renders immutable history and confirms a restore before creating a new revision', async () => {
    const { base, store } = await fixture(); const cookies = await login(base); const csrf = cookies.split('; ').find((value) => value.startsWith('admin_csrf='))!.split('=')[1]; const head = store.state().headRevisionId!; store.save(sample('saved'), head);
    const history = await request(base, '/admin/history', { headers: { cookie: cookies } }); const html = await history.text(); expect(history.status).toBe(200); expect(html).toContain('Revision history'); expect(html).toContain('Restore revision 1'); expect(html).toContain('name="confirm" value="restore"');
    const rejected = await request(base, '/admin/history/1', { method: 'POST', headers: { cookie: cookies, origin: 'http://admin.test', 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ csrf, expectedHeadRevisionId: String(store.state().headRevisionId) }) }); expect(rejected.status).toBe(422);
    const restored = await request(base, '/admin/history/1', { method: 'POST', headers: { cookie: cookies, origin: 'http://admin.test', 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ csrf, expectedHeadRevisionId: String(store.state().headRevisionId), confirm: 'restore' }) }); expect(restored.status).toBe(303); expect(store.history()).toHaveLength(3);
  });
});
