import { createServer } from 'node:http';
import { scryptSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PASSWORD = 'correct horse battery staple';
const FIXED_TIME = '2026-08-04 00:00:00';
const sample = { companies: { greenhouse: [{ name: 'NXP', token: 'nxp' }], lever: [], ashby: [] }, filters: { required: ['firmware'], bonus: ['rtos'], excluded: ['sales'], matchAll: [['firmware']], experience: { maxYears: 5 }, location: { userCountry: 'AR', allowRemote: true } } };
const credential = (): string => { const salt = Buffer.from('admin-e2e-salt'); const digest = scryptSync(PASSWORD, salt, 16, { N: 16384, r: 8, p: 1, maxmem: 32 * 1024 * 1024 }); return `scrypt$16384$8$1$${salt.toString('base64')}$${digest.toString('base64')}`; };

export { PASSWORD };

export async function reset(baseURL: string): Promise<void> {
  const response = await fetch(`${baseURL}/__e2e/reset`, { method: 'POST' });
  if (!response.ok) throw new Error(`fixture reset failed: ${response.status}`);
}

async function serve(): Promise<void> {
  const { createAstroAdminServer } = await import('../../../dist/astro-host.mjs');
  const { DatabaseManager } = await import('../../../dist/storage/database.js');
  const { ConfigRepository } = await import('../../../dist/storage/config-repository.js');
  let directory = '';
  let database: InstanceType<typeof DatabaseManager>;
  let admin: Awaited<ReturnType<typeof createAstroAdminServer>>;
  const boot = async (): Promise<void> => {
    database?.close();
    if (directory) rmSync(directory, { recursive: true, force: true });
    directory = mkdtempSync(join(tmpdir(), 'job-monitor-e2e-'));
    database = new DatabaseManager(join(directory, 'jobs.db'));
    const store = new ConfigRepository(database);
    store.bootstrap(sample);
    database.getDatabase().exec(`DROP TRIGGER config_revisions_immutable; UPDATE config_revisions SET created_at = '${FIXED_TIME}'; CREATE TRIGGER config_revisions_immutable BEFORE UPDATE ON config_revisions BEGIN SELECT RAISE(ABORT, 'config revisions are immutable'); END;`);
    admin = await createAstroAdminServer({ configuration: store, database, credentialHash: credential(), allowedOrigin: 'http://localhost:4173', clock: { now: () => Date.parse(`${FIXED_TIME} UTC`) } });
  };
  await boot();
  const server = createServer(async (request, response) => {
    if (request.url === '/fonts/IBMPlexSans-Variable.woff2' && request.method === 'GET') { response.writeHead(200, { 'content-type': 'font/woff2' }).end(readFileSync(join(process.cwd(), 'public/fonts/IBMPlexSans-Variable.woff2'))); return; }
    if (request.url === '/__e2e/reset' && request.method === 'POST') { await boot(); response.writeHead(204).end(); return; }
    admin.emit('request', request, response);
  });
  server.listen(4173, '127.0.0.1');
  const stop = (): void => { server.close(); database.close(); rmSync(directory, { recursive: true, force: true }); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}

if (process.argv.includes('--serve')) void serve();
