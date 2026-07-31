import type { IncomingHttpHeaders } from 'http';

export const cookies = (headers: IncomingHttpHeaders): Record<string, string> => Object.fromEntries((headers.cookie ?? '').split(';').map((part) => part.trim().split('=', 2)).filter(([key, value]) => key && value));
export const isTraversal = (path: string): boolean => path.split('/').some((part) => { try { return decodeURIComponent(part) === '..'; } catch { return true; } });
export const redact = (value: unknown): unknown => Array.isArray(value) ? value.map(redact) : typeof value === 'object' && value !== null ? Object.fromEntries(Object.entries(value).filter(([key]) => !/(password|secret|telegram|cookie|csrf)/i.test(key)).map(([key, entry]) => [key, redact(entry)])) : value;
export const onRequest = (_context: unknown, next: () => Response | Promise<Response>): Response | Promise<Response> => next();
