import type { Server } from 'node:http';
import { createAdminServer, type AdminSsrHandler, type ServerDependencies } from './server.mjs';

interface AstroEntry { handler: AdminSsrHandler; }

function isAstroEntry(value: unknown): value is AstroEntry { return typeof value === 'object' && value !== null && 'handler' in value && typeof value.handler === 'function'; }

export async function createAstroAdminServer(dependencies: ServerDependencies): Promise<Server> {
  const entry: unknown = await import('./astro/server/entry.mjs' as string);
  if (!isAstroEntry(entry)) throw new Error('Astro SSR entry is unavailable; run pnpm run build:astro first.');
  return createAdminServer({ ...dependencies, ssrHandler: entry.handler });
}
