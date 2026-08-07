import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AdminActions } from './actions/index.js';
import { AdminAuth, AUTH, type AuthClock } from './admin/auth.js';
import { blankValues, formConfiguration, pageContext, pageForm, pageValues, renderAdminPage, PAGE, type AdminPage, type AdminPageValues } from './admin/pages.js';
import { validateRuntimeConfiguration } from './admin/validation.js';
import type { RuntimeConfiguration } from './config/runtime.js';
import { cookies, isTraversal, redact } from './middleware.js';
import type { ConfigRepository, ConfigurationResult } from './storage/config-repository.js';
import type { DatabaseManager } from './storage/database.js';

const CONTENT = { JSON: { 'content-type': 'application/json; charset=utf-8' }, HTML: { 'content-type': 'text/html; charset=utf-8' } } as const;
const ADMIN_FONT = { PATH: '/fonts/IBMPlexSans-Variable.woff2', FILE: join(process.cwd(), 'dist/astro/client/fonts/IBMPlexSans-Variable.woff2'), CONTENT: { 'content-type': 'font/woff2' } } as const;
const PRIVATE_HOST = '127.0.0.1';
export interface SsrLocals { page: AdminPage; }
export interface AdminSsrHandler { (request: IncomingMessage, response: ServerResponse, next: () => void, locals: SsrLocals): void; }
export interface ServerDependencies { configuration: ConfigRepository; database: DatabaseManager; credentialHash?: string; allowedOrigin?: string; clock?: AuthClock; ssrHandler?: AdminSsrHandler; readiness?: () => boolean; }
interface SaveRequest { expectedHeadRevisionId: number; payload: RuntimeConfiguration; }
interface RestoreRequest { expectedHeadRevisionId: number; }
const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const html = (request: IncomingMessage): boolean => request.headers.accept?.includes('text/html') ?? false;
const cookie = (name: string, value: string, httpOnly: boolean): string => `${name}=${value}; Path=/admin; SameSite=Strict; Secure${httpOnly ? '; HttpOnly' : ''}`;
const configuredCredential = (value?: string): string => value ?? readFileSync(process.env.ADMIN_PASSWORD_HASH_FILE ?? (() => { throw new Error('ADMIN_PASSWORD_HASH_FILE is required'); })(), 'utf8').trim();

function send(response: ServerResponse, status: number, body?: unknown): void { if (body === undefined) { response.writeHead(status); response.end(); return; } response.writeHead(status, CONTENT.JSON); response.end(JSON.stringify(redact(body))); }
function sendHtml(response: ServerResponse, status: number, page: AdminPage): void { response.writeHead(status, CONTENT.HTML); response.end(renderAdminPage(page)); }
async function input(request: IncomingMessage): Promise<unknown> { let value = ''; let bytes = 0; let tooLarge = false; for await (const chunk of request) { bytes += chunk.length; if (!tooLarge && bytes <= 65536) value += chunk; else tooLarge = true; } if (tooLarge) throw new Error('body too large'); return request.headers['content-type']?.includes('application/x-www-form-urlencoded') ? new URLSearchParams(value) : value ? JSON.parse(value) : {}; }
function saveRequest(value: unknown): SaveRequest | undefined { if (!record(value) || typeof value.expectedHeadRevisionId !== 'number' || !Number.isSafeInteger(value.expectedHeadRevisionId) || !record(value.payload) || validateRuntimeConfiguration(value.payload).length) return undefined; return { expectedHeadRevisionId: value.expectedHeadRevisionId, payload: value.payload as unknown as RuntimeConfiguration }; }
function restoreRequest(value: unknown): RestoreRequest | undefined { return record(value) && typeof value.expectedHeadRevisionId === 'number' && Number.isSafeInteger(value.expectedHeadRevisionId) ? { expectedHeadRevisionId: value.expectedHeadRevisionId } : undefined; }
function formNumber(values: URLSearchParams): number | undefined { const value = Number(values.get('expectedHeadRevisionId')); return Number.isSafeInteger(value) ? value : undefined; }
function result(response: ServerResponse, value: ConfigurationResult): void { send(response, value.ok ? 201 : value.code === 'STALE_REVISION' ? 409 : value.code === 'INVALID_CONFIG' ? 422 : 404, value.ok ? { revision: value.revision } : { error: 'configuration request rejected', code: value.code, errors: value.errors }); }

export function createAdminServer(dependencies: ServerDependencies): Server {
  const actions = new AdminActions(dependencies.configuration); const auth = new AdminAuth(dependencies.database, configuredCredential(dependencies.credentialHash), dependencies.clock); const origin = dependencies.allowedOrigin ?? process.env.ADMIN_ALLOWED_ORIGIN ?? 'https://admin.local';
  const page = (kind: AdminPage['kind'], csrf = '', values?: AdminPageValues, message?: string, errors?: string[]): AdminPage => { const current = actions.current(); const revision = current.revision; return { kind, csrf, headRevisionId: dependencies.configuration.state().headRevisionId, values: values ?? (revision ? pageValues(revision.payload) : blankValues()), context: pageContext(revision), revisions: actions.history(), message, errors }; };
  const view = (request: IncomingMessage, response: ServerResponse, status: number, model: AdminPage): void => { if (dependencies.ssrHandler) { const writeHead = response.writeHead.bind(response) as ServerResponse['writeHead']; response.writeHead = ((code: number, ...args: unknown[]) => Reflect.apply(writeHead, response, [code === 200 ? status : code, ...args])) as unknown as ServerResponse['writeHead']; response.statusCode = status; request.method = 'GET'; dependencies.ssrHandler(request, response, () => sendHtml(response, status, model), { page: model }); return; } sendHtml(response, status, model); };
  return createServer(async (request, response) => {
    try {
      const rawPath = (request.url ?? '/').split('?', 1)[0]; if (isTraversal(rawPath)) { send(response, 404, { error: 'not found' }); return; }
      const path = new URL(request.url ?? '/', 'http://localhost').pathname; const method = request.method ?? 'GET';
      if (path === '/health/live' && method === 'GET') { send(response, 200, { status: 'ok', bindDefault: PRIVATE_HOST }); return; }
      if (path === '/health/ready' && method === 'GET') { send(response, dependencies.readiness?.() ? 200 : 503, { status: dependencies.readiness?.() ? 'ready' : 'unready' }); return; }
      if (path === '/admin/login' && method === 'GET' && html(request)) { view(request, response, 200, page(PAGE.LOGIN)); return; }
      if (path === '/admin/login' && method === 'POST') {
        try { const value = await input(request); const password = value instanceof URLSearchParams ? value.get('password') ?? '' : record(value) && typeof value.password === 'string' ? value.password : ''; const attempt = auth.login(password, request.socket.remoteAddress ?? 'unknown');
          if (attempt === AUTH.THROTTLED || attempt === AUTH.UNAUTHORIZED) { if (html(request)) { view(request, response, attempt === AUTH.THROTTLED ? 429 : 401, page(PAGE.LOGIN, '', undefined, 'Login failed. Check your credentials and try again.')); } else send(response, attempt === AUTH.THROTTLED ? 429 : 401, { error: 'login rejected' }); return; }
          response.setHeader('set-cookie', [cookie('admin_session', attempt.token, true), cookie('admin_csrf', attempt.csrf, false)]); if (html(request)) { response.writeHead(303, { location: '/admin' }); response.end(); } else send(response, 204);
        } catch { if (html(request)) view(request, response, 400, page(PAGE.LOGIN, '', undefined, 'Login failed. Check your credentials and try again.')); else send(response, 400, { error: 'invalid request' }); } return;
      }
      if (path === ADMIN_FONT.PATH && method === 'GET') { try { const font = readFileSync(ADMIN_FONT.FILE); response.writeHead(200, ADMIN_FONT.CONTENT); response.end(font); } catch { send(response, 404, { error: 'not found' }); } return; }
      if (path !== '/admin' && !path.startsWith('/admin/')) { send(response, 404, { error: 'not found' }); return; }
      const values = cookies(request.headers); const session = auth.authorize(values.admin_session); if (session === AUTH.UNAUTHORIZED) { if (html(request)) view(request, response, 401, page(PAGE.LOGIN)); else send(response, 401, { error: 'unauthorized' }); return; }
      const csrf = request.headers['x-csrf-token']; const authorized = (proof: string | undefined): boolean => request.headers.origin === origin && auth.csrf(session, proof);
      if (path === '/admin' && method === 'GET' && html(request)) { view(request, response, 200, page(PAGE.CONFIGURATION, values.admin_csrf)); return; }
      if (path === '/admin/history' && method === 'GET' && html(request)) { view(request, response, 200, page(PAGE.HISTORY, values.admin_csrf)); return; }
      if (path === '/admin' && method === 'POST' && html(request)) { const data = await input(request); if (!(data instanceof URLSearchParams) || !authorized(data.get('csrf') ?? undefined)) { view(request, response, 403, page(PAGE.CONFIGURATION, values.admin_csrf, data instanceof URLSearchParams ? pageForm(data) : undefined, 'Request rejected.')); return; } const expected = formNumber(data); const submitted = pageForm(data); const saved = expected === undefined ? { ok: false, code: 'INVALID_CONFIG', errors: ['A current revision is required.'] } as ConfigurationResult : actions.save(formConfiguration(submitted, actions.current().revision!.payload), expected); if (saved.ok) { response.writeHead(303, { location: '/admin?status=saved' }); response.end(); } else view(request, response, saved.code === 'STALE_REVISION' ? 409 : 422, page(saved.code === 'STALE_REVISION' ? PAGE.CONFLICT : PAGE.CONFIGURATION, values.admin_csrf, submitted, saved.code === 'STALE_REVISION' ? 'Configuration changed in another session. Review latest before retrying.' : undefined, saved.errors)); return; }
      const restore = /^\/admin\/history\/(\d+)$/.exec(path); if (restore && method === 'POST' && html(request)) { const data = await input(request); if (!(data instanceof URLSearchParams) || !authorized(data.get('csrf') ?? undefined) || data.get('confirm') !== 'restore') { view(request, response, 422, page(PAGE.HISTORY, values.admin_csrf, undefined, 'Confirm the restore before continuing.')); return; } const expected = formNumber(data); const restored = expected === undefined ? { ok: false, code: 'INVALID_CONFIG' } as ConfigurationResult : actions.restore(Number(restore[1]), expected); if (restored.ok) { response.writeHead(303, { location: '/admin/history?status=restored' }); response.end(); } else view(request, response, restored.code === 'STALE_REVISION' ? 409 : 422, page(PAGE.HISTORY, values.admin_csrf, undefined, restored.code === 'STALE_REVISION' ? 'Configuration changed in another session. Review latest before retrying.' : 'Restore failed.')); return; }
      const mutation = method !== 'GET'; if (mutation && !authorized(Array.isArray(csrf) ? csrf[0] : csrf)) { send(response, 403, { error: 'forbidden' }); return; }
      if (path === '/admin/config' && method === 'GET') { send(response, 200, actions.current()); return; }
      if (path === '/admin/history' && method === 'GET') { send(response, 200, { revisions: actions.history() }); return; }
      if (path === '/admin/logout' && method === 'POST') { auth.logout(values.admin_session!); response.setHeader('set-cookie', [cookie('admin_session', '', true) + '; Max-Age=0', cookie('admin_csrf', '', false) + '; Max-Age=0']); send(response, 204); return; }
      try { if (path === '/admin/config' && method === 'PUT') { const data = saveRequest(await input(request)); if (!data) { send(response, 422, { error: 'configuration request rejected' }); return; } result(response, actions.save(data.payload, data.expectedHeadRevisionId)); return; } const match = /^\/admin\/restore\/(\d+)$/.exec(path); if (match && method === 'POST') { const data = restoreRequest(await input(request)); if (!data) { send(response, 422, { error: 'configuration request rejected' }); return; } result(response, actions.restore(Number(match[1]), data.expectedHeadRevisionId)); return; } } catch { send(response, 400, { error: 'invalid request' }); return; }
      const known = path === '/admin/config' || path === '/admin/history' || path === '/admin/logout' || /^\/admin\/restore\/\d+$/.test(path); send(response, known ? 405 : 404, { error: known ? 'method not allowed' : 'not found' });
    } catch { if (html(request)) view(request, response, 500, page(PAGE.LOGIN, '', undefined, 'Service unavailable. Try again later.')); else send(response, 500, { error: 'service unavailable' }); }
  });
}

export { PRIVATE_HOST };
