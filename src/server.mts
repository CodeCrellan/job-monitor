import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { AdminActions } from './actions/index.js';
import { AdminAuth, AUTH, type AuthClock } from './admin/auth.js';
import { validateRuntimeConfiguration } from './admin/validation.js';
import type { RuntimeConfiguration } from './config/runtime.js';
import { cookies, isTraversal, redact } from './middleware.js';
import type { ConfigRepository, ConfigurationResult } from './storage/config-repository.js';
import type { DatabaseManager } from './storage/database.js';

const JSON_TYPE = { 'content-type': 'application/json; charset=utf-8' };
const PRIVATE_HOST = '127.0.0.1';
interface ServerDependencies { configuration: ConfigRepository; database: DatabaseManager; credentialHash?: string; allowedOrigin?: string; clock?: AuthClock; }
interface SaveRequest { expectedHeadRevisionId: number; payload: RuntimeConfiguration; }
interface RestoreRequest { expectedHeadRevisionId: number; }
const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const cookie = (name: string, value: string, httpOnly: boolean): string => `${name}=${value}; Path=/admin; SameSite=Strict; Secure${httpOnly ? '; HttpOnly' : ''}`;

function configuredCredential(value?: string): string {
  if (value) return value;
  const path = process.env.ADMIN_PASSWORD_HASH_FILE;
  if (!path) throw new Error('ADMIN_PASSWORD_HASH_FILE is required');
  return readFileSync(path, 'utf8').trim();
}

function send(response: ServerResponse, status: number, body?: unknown): void {
  if (body === undefined) { response.writeHead(status); response.end(); return; }
  response.writeHead(status, JSON_TYPE); response.end(JSON.stringify(redact(body)));
}

async function body(request: IncomingMessage): Promise<unknown> {
  let value = ''; for await (const chunk of request) { value += chunk; if (value.length > 65536) throw new Error('body too large'); }
  return value ? JSON.parse(value) : {};
}

function saveRequest(value: unknown): SaveRequest | undefined {
  if (!record(value) || typeof value.expectedHeadRevisionId !== 'number' || !Number.isSafeInteger(value.expectedHeadRevisionId) || !record(value.payload) || validateRuntimeConfiguration(value.payload).length) return undefined;
  return { expectedHeadRevisionId: value.expectedHeadRevisionId, payload: value.payload as unknown as RuntimeConfiguration };
}
function restoreRequest(value: unknown): RestoreRequest | undefined { return record(value) && typeof value.expectedHeadRevisionId === 'number' && Number.isSafeInteger(value.expectedHeadRevisionId) ? { expectedHeadRevisionId: value.expectedHeadRevisionId } : undefined; }
function result(response: ServerResponse, value: ConfigurationResult): void { send(response, value.ok ? 201 : value.code === 'STALE_REVISION' ? 409 : value.code === 'INVALID_CONFIG' ? 422 : 404, value.ok ? { revision: value.revision } : { error: 'configuration request rejected', code: value.code, errors: value.errors }); }

export function createAdminServer(dependencies: ServerDependencies): Server {
  const actions = new AdminActions(dependencies.configuration); const auth = new AdminAuth(dependencies.database, configuredCredential(dependencies.credentialHash), dependencies.clock);
  const origin = dependencies.allowedOrigin ?? process.env.ADMIN_ALLOWED_ORIGIN ?? 'https://admin.local';
  return createServer(async (request, response) => {
    const rawPath = (request.url ?? '/').split('?', 1)[0];
    if (isTraversal(rawPath)) { send(response, 404, { error: 'not found' }); return; }
    const path = new URL(request.url ?? '/', 'http://localhost').pathname; const method = request.method ?? 'GET';
    if (path === '/health/live' && method === 'GET') { send(response, 200, { status: 'ok', bindDefault: PRIVATE_HOST }); return; }
    if (path === '/admin/login' && method === 'POST') {
      try { const input = await body(request); const attempt = auth.login(record(input) && typeof input.password === 'string' ? input.password : '', request.socket.remoteAddress ?? 'unknown'); if (attempt === AUTH.THROTTLED) { send(response, 429, { error: 'login rejected' }); return; } if (attempt === AUTH.UNAUTHORIZED) { send(response, 401, { error: 'login rejected' }); return; } response.setHeader('set-cookie', [cookie('admin_session', attempt.token, true), cookie('admin_csrf', attempt.csrf, false)]); send(response, 204); } catch { send(response, 400, { error: 'invalid request' }); } return;
    }
    if (!path.startsWith('/admin/')) { send(response, 404, { error: 'not found' }); return; }
    const values = cookies(request.headers); const session = auth.authorize(values.admin_session);
    if (session === AUTH.UNAUTHORIZED) { send(response, 401, { error: 'unauthorized' }); return; }
    const mutation = method !== 'GET';
    const csrf = request.headers['x-csrf-token'];
    if (mutation && (request.headers.origin !== origin || !auth.csrf(session, Array.isArray(csrf) ? csrf[0] : csrf))) { send(response, 403, { error: 'forbidden' }); return; }
    if (path === '/admin/config' && method === 'GET') { send(response, 200, actions.current()); return; }
    if (path === '/admin/history' && method === 'GET') { send(response, 200, { revisions: actions.history() }); return; }
    if (path === '/admin/logout' && method === 'POST') { auth.logout(values.admin_session!); response.setHeader('set-cookie', [cookie('admin_session', '', true) + '; Max-Age=0', cookie('admin_csrf', '', false) + '; Max-Age=0']); send(response, 204); return; }
    try {
      if (path === '/admin/config' && method === 'PUT') { const input = saveRequest(await body(request)); if (!input) { send(response, 422, { error: 'configuration request rejected' }); return; } result(response, actions.save(input.payload, input.expectedHeadRevisionId)); return; }
      const match = /^\/admin\/restore\/(\d+)$/.exec(path); if (match && method === 'POST') { const input = restoreRequest(await body(request)); if (!input) { send(response, 422, { error: 'configuration request rejected' }); return; } result(response, actions.restore(Number(match[1]), input.expectedHeadRevisionId)); return; }
    } catch { send(response, 400, { error: 'invalid request' }); return; }
    const known = path === '/admin/config' || path === '/admin/history' || path === '/admin/logout' || /^\/admin\/restore\/\d+$/.test(path);
    send(response, known ? 405 : 404, { error: known ? 'method not allowed' : 'not found' });
  });
}

export { PRIVATE_HOST };
