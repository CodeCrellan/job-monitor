import { mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { scryptSync } from 'node:crypto';
import { createRequire } from 'node:module';

const root = process.cwd();
const require = createRequire(import.meta.url);
const { DatabaseManager } = require(join(root, 'dist/storage/database.js'));
const { ConfigRepository } = require(join(root, 'dist/storage/config-repository.js'));
const { createAstroAdminServer } = await import(pathToFileURL(join(root, 'dist/astro-host.mjs')).href);

const assert = (condition, message) => { if (!condition) throw new Error(message); };
const sample = (token = 'initial') => ({
  companies: { greenhouse: [{ name: 'NXP', token }], lever: [], ashby: [] },
  filters: {
    required: ['firmware'], bonus: ['rtos'], excluded: ['sales'], matchAll: [['embedded', 'linux']],
    experience: { enabled: true, maxYears: 5 },
    location: { enabled: true, userCountry: 'MX', allowRemote: true, allowVisaSponsorship: false },
  },
});
const credential = () => {
  const salt = Buffer.from('unit2-runtime-salt');
  const digest = scryptSync('correct horse battery staple', salt, 32, { N: 16384, r: 8, p: 1, maxmem: 32 * 1024 * 1024 });
  return `scrypt$16384$8$1$${salt.toString('base64')}$${digest.toString('base64')}`;
};
const directory = mkdtempSync(join(tmpdir(), 'job-monitor-unit2-runtime-'));
let server;

try {
  const database = new DatabaseManager(join(directory, 'jobs.db'));
  const store = new ConfigRepository(database);
  store.bootstrap(sample());
  server = await createAstroAdminServer({ configuration: store, database, credentialHash: credential(), allowedOrigin: 'http://admin.test' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string', 'server did not bind');
  const base = `http://127.0.0.1:${address.port}`;
  const request = (path, init = {}) => fetch(`${base}${path}`, { redirect: 'manual', ...init, headers: { accept: 'text/html', ...(init.headers ?? {}) } });

  const font = await request('/fonts/IBMPlexSans-Variable.woff2');
  const fontBytes = Buffer.from(await font.arrayBuffer());
  assert(font.status === 200 && font.headers.get('content-type') === 'font/woff2', `font response ${font.status} ${font.headers.get('content-type')}`);
  const fontFile = join(root, 'dist/astro/client/fonts/IBMPlexSans-Variable.woff2');
  assert(fontBytes.length > 0 && fontBytes.equals(readFileSync(fontFile)), 'font bytes differ from build output');
  const missingFontFile = `${fontFile}.missing`;
  let missingFont;
  renameSync(fontFile, missingFontFile);
  try { missingFont = await request('/fonts/IBMPlexSans-Variable.woff2'); } finally { renameSync(missingFontFile, fontFile); }
  assert(missingFont.status === 404 && missingFont.headers.get('content-type')?.includes('application/json'), `missing font response ${missingFont.status} ${missingFont.headers.get('content-type')}`);
  const missingFontBody = await missingFont.text();
  assert(missingFontBody.includes('"error":"not found"') && !missingFontBody.includes(root), 'missing font leaked server details');
  assert((await request('/health/live')).status === 200, 'server did not survive missing font');
  for (const path of ['/outside-admin', '/fonts/%2e%2e/server.mjs']) { const response = await request(path); const body = await response.json(); assert(response.status === 404 && response.headers.get('content-type')?.includes('application/json') && body.error === 'not found', `non-admin boundary ${path} ${response.status}`); }

  const anonymous = await request('/admin');
  const anonymousHtml = await anonymous.text();
  assert(anonymous.status === 401, `anonymous status ${anonymous.status}`);
  assert(anonymousHtml.includes('data-page-state="login"') && anonymousHtml.includes('<h1 id="admin-title">Administrator login</h1>'), '401 did not use semantic Astro login');

  const wrong = await request('/admin/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ password: '<wrong-secret>' }) });
  const wrongHtml = await wrong.text();
  assert(wrong.status === 401, `wrong-login status ${wrong.status}`);
  assert(wrongHtml.includes('data-page-state="login"') && wrongHtml.includes('Login failed. Check your credentials and try again.'), 'wrong login did not use generic Astro error');
  assert(!wrongHtml.includes('&lt;wrong-secret&gt;') && !wrongHtml.includes('<wrong-secret>'), 'submitted password was rendered');

  const login = await request('/admin/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ password: 'correct horse battery staple' }) });
  assert(login.status === 303 && login.headers.get('location') === '/admin', `login redirect ${login.status}`);
  const cookies = login.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ');
  const csrf = cookies.split('; ').find((value) => value.startsWith('admin_csrf='))?.split('=')[1];
  assert(Boolean(csrf), 'csrf cookie missing');

  const configuration = await request('/admin', { headers: { cookie: cookies } });
  const configurationHtml = await configuration.text();
  assert(configuration.status === 200, `configuration status ${configuration.status}`);
  assert(configurationHtml.includes('data-page-state="configuration"'), 'configuration did not use Astro state');
  assert(configurationHtml.includes('<h1 id="configuration-title">Configuration</h1>') && configurationHtml.includes('<h2 id="server-context-title">Server-owned context</h2>'), 'configuration semantic hierarchy missing');
  for (const field of ['greenhouse', 'lever', 'ashby', 'required', 'bonus', 'excluded']) assert(configurationHtml.includes(`name="${field}"`), `editable field ${field} missing`);
  for (const field of ['matchAll', 'experience', 'location', 'revisionId', 'operation', 'actor', 'timestamp']) assert(!configurationHtml.includes(`name="${field}"`), `read-only field ${field} became editable`);
  for (const forbidden of ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID', 'ADMIN_PASSWORD_HASH_FILE', 'DB_PATH']) assert(!configurationHtml.includes(forbidden), `forbidden secret label ${forbidden} rendered`);

  const head = store.state().headRevisionId;
  const beforeRejected = store.history().length;
  const rejectedOrigin = await request('/admin', { method: 'POST', headers: { cookie: cookies, origin: 'http://evil.test', 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ csrf, expectedHeadRevisionId: String(head), greenhouse: 'NXP:<forged>', lever: '', ashby: '', required: 'firmware', bonus: 'rtos', excluded: 'sales', matchAll: 'forged', telegram: 'secret' }) });
  const rejectedOriginHtml = await rejectedOrigin.text();
  assert(rejectedOrigin.status === 403, `origin rejection status ${rejectedOrigin.status}`);
  assert(rejectedOriginHtml.includes('data-page-state="configuration"') && rejectedOriginHtml.includes('Request rejected.'), '403 did not route through Astro configuration');
  assert(rejectedOriginHtml.includes('NXP:&lt;forged&gt;') && !rejectedOriginHtml.includes('NXP:<forged>'), 'rejected submitted value was not escaped');
  assert(store.history().length === beforeRejected, 'rejected origin mutated history');

  const invalid = await request('/admin', { method: 'POST', headers: { cookie: cookies, origin: 'http://admin.test', 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ csrf, expectedHeadRevisionId: String(head), greenhouse: 'bad id', lever: '', ashby: '', required: 'firmware', bonus: 'rtos', excluded: 'sales' }) });
  const invalidHtml = await invalid.text();
  assert(invalid.status === 422 && invalidHtml.includes('data-page-state="configuration"') && invalidHtml.includes('Correct the highlighted fields'), '422 validation did not route through Astro');

  store.save(sample('newer'), head);
  const conflict = await request('/admin', { method: 'POST', headers: { cookie: cookies, origin: 'http://admin.test', 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ csrf, expectedHeadRevisionId: String(head), greenhouse: 'NXP:<submitted>', lever: '', ashby: '', required: 'firmware', bonus: 'rtos', excluded: 'sales', matchAll: 'forged' }) });
  const conflictHtml = await conflict.text();
  assert(conflict.status === 409, `conflict status ${conflict.status}`);
  assert(conflictHtml.includes('data-page-state="conflict"') && conflictHtml.includes('<h1 id="configuration-title">Configuration conflict</h1>'), '409 did not use conflict Astro state');
  assert(conflictHtml.includes('NXP:&lt;submitted&gt;') && !conflictHtml.includes('NXP:<submitted>'), 'conflict did not preserve and escape submitted input');
  assert(store.history().at(-1).payload.companies.greenhouse[0].token === 'newer', 'stale conflict overwrote current data');

  const history = await request('/admin/history', { headers: { cookie: cookies } });
  const historyHtml = await history.text();
  assert(history.status === 200 && historyHtml.includes('data-page-state="history"') && historyHtml.includes('<h1 id="history-title">Revision history</h1>'), 'history did not use semantic Astro state');
  const immutableRevision = JSON.stringify(store.history()[0]);
  const restoreRejected = await request('/admin/history/1', { method: 'POST', headers: { cookie: cookies, origin: 'http://admin.test', 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ csrf, expectedHeadRevisionId: String(store.state().headRevisionId) }) });
  const restoreRejectedHtml = await restoreRejected.text();
  assert(restoreRejected.status === 422 && restoreRejectedHtml.includes('data-page-state="history"') && restoreRejectedHtml.includes('Confirm the restore before continuing.'), '422 restore confirmation did not use Astro history');
  const lengthBeforeRestore = store.history().length;
  const restored = await request('/admin/history/1', { method: 'POST', headers: { cookie: cookies, origin: 'http://admin.test', 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ csrf, expectedHeadRevisionId: String(store.state().headRevisionId), confirm: 'restore' }) });
  assert(restored.status === 303 && restored.headers.get('location') === '/admin/history?status=restored', `restore redirect ${restored.status}`);
  const afterRestore = store.history();
  assert(afterRestore.length === lengthBeforeRestore + 1 && afterRestore.at(-1).restoredFromRevisionId === 1, 'restore did not create lineage revision');
  assert(JSON.stringify(afterRestore[0]) === immutableRevision, 'historical revision mutated');

  const staleRestore = await request('/admin/history/1', { method: 'POST', headers: { cookie: cookies, origin: 'http://admin.test', 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ csrf, expectedHeadRevisionId: String(head), confirm: 'restore' }) });
  const staleRestoreHtml = await staleRestore.text();
  assert(staleRestore.status === 409 && staleRestoreHtml.includes('data-page-state="history"') && staleRestoreHtml.includes('Configuration changed in another session.'), '409 restore conflict did not use Astro history');

  const oversizedInput = `sensitive-admin-input-${'x'.repeat(66000)}`;
  const oversized = await request('/admin', { method: 'POST', headers: { cookie: cookies, origin: 'http://admin.test', 'content-type': 'application/x-www-form-urlencoded' }, body: `csrf=${csrf}&greenhouse=${oversizedInput}` });
  const oversizedHtml = await oversized.text();
  const oversizedSafe = oversized.status === 500 && oversized.headers.get('content-type')?.includes('text/html') && oversizedHtml.includes('data-page-state="login"') && oversizedHtml.includes('<main') && oversizedHtml.includes('Service unavailable. Try again later.') && !oversizedHtml.includes(oversizedInput);
  assert(oversizedSafe, '500 HTML error did not use safe Astro rendering');

  let throttled;
  for (let index = 0; index < 6; index += 1) throttled = await request('/admin/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ password: `wrong-${index}` }) });
  const throttledHtml = await throttled.text();
  assert(throttled.status === 429 && throttledHtml.includes('data-page-state="login"') && throttledHtml.includes('Login failed. Check your credentials and try again.'), '429 did not use generic Astro login error');

  const methodBoundary = await request('/admin/logout', { headers: { cookie: cookies } });
  assert(methodBoundary.status === 405 && (await methodBoundary.text()).includes('method not allowed'), 'existing method boundary changed');

  console.log(JSON.stringify({
    statuses: { login: 303, anonymous: 401, configuration: 200, history: 200, conflict: 409, invalid: 422, rejectedOrigin: 403, restoreConfirmation: 422, restore: 303, staleRestore: 409, oversized: 500, throttled: 429, methodBoundary: 405 },
    astroStates: ['login', 'configuration', 'conflict', 'history'],
    escapedSubmittedInput: true,
    serverOwnedFieldsImmutable: true,
    historicalRevisionImmutable: true,
    forbiddenSecretLabelsAbsent: true,
    oversizedError: { status: oversized.status, contentType: oversized.headers.get('content-type'), semanticAstro: oversizedSafe },
  }));
} finally {
  if (server) await new Promise((resolve) => server.close(resolve));
  rmSync(directory, { force: true, recursive: true });
}
