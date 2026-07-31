import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'crypto';
import type { DatabaseManager } from '../storage/database';

const AUTH = { UNAUTHORIZED: 'unauthorized', FORBIDDEN: 'forbidden', THROTTLED: 'throttled' } as const;
const hash = (value: string): string => createHash('sha256').update(value).digest('hex');
const SESSION_MS = 8 * 60 * 60 * 1000;
const IDLE_MS = 30 * 60 * 1000;
const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILURES = 5;

interface SessionRow { csrf_hash: string; credential_fingerprint: string; created_at: number; expires_at: number; last_seen_at: number; revoked_at: number | null; }
interface AttemptRow { window_started_at: number; failures: number; blocked_until: number | null; }
export interface AuthClock { now(): number; }
export interface AuthSession { token: string; csrf: string; expiresAt: number; }

export class AdminAuth {
  private readonly fingerprint: string;
  constructor(private readonly database: DatabaseManager, private readonly credential: string, private readonly clock: AuthClock = { now: () => Date.now() }) { if (!this.validCredential()) throw new Error('ADMIN_PASSWORD_HASH_FILE must contain a valid scrypt credential hash'); this.fingerprint = hash(credential); }
  login(password: string, client: string): AuthSession | typeof AUTH.UNAUTHORIZED | typeof AUTH.THROTTLED {
    const db = this.database.getDatabase(); const now = this.clock.now(); const key = hash(client);
    const attempt = db.prepare('SELECT window_started_at, failures, blocked_until FROM login_attempts WHERE key_hash = ?').get(key) as AttemptRow | undefined;
    if (attempt?.blocked_until && attempt.blocked_until > now) return AUTH.THROTTLED;
    if (!this.matches(password)) {
      const failures = !attempt || attempt.window_started_at + WINDOW_MS <= now ? 1 : attempt.failures + 1;
      const blocked = failures > MAX_FAILURES ? now + WINDOW_MS : null;
      db.prepare('INSERT INTO login_attempts (key_hash, window_started_at, failures, blocked_until) VALUES (?, ?, ?, ?) ON CONFLICT(key_hash) DO UPDATE SET window_started_at = excluded.window_started_at, failures = excluded.failures, blocked_until = excluded.blocked_until').run(key, failures === 1 ? now : attempt!.window_started_at, failures, blocked);
      return blocked ? AUTH.THROTTLED : AUTH.UNAUTHORIZED;
    }
    db.prepare('DELETE FROM login_attempts WHERE key_hash = ?').run(key);
    const token = randomBytes(32).toString('base64url'); const csrf = randomBytes(32).toString('base64url'); const expiresAt = now + SESSION_MS;
    db.prepare('INSERT INTO admin_sessions (token_hash, csrf_hash, credential_fingerprint, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)').run(hash(token), hash(csrf), this.fingerprint, now, expiresAt, now);
    return { token, csrf, expiresAt };
  }
  authorize(token: string | undefined): typeof AUTH.UNAUTHORIZED | SessionRow {
    if (!token) return AUTH.UNAUTHORIZED;
    const row = this.database.getDatabase().prepare('SELECT csrf_hash, credential_fingerprint, created_at, expires_at, last_seen_at, revoked_at FROM admin_sessions WHERE token_hash = ?').get(hash(token)) as SessionRow | undefined;
    const now = this.clock.now();
    if (!row || row.revoked_at || row.credential_fingerprint !== this.fingerprint || row.expires_at <= now || row.last_seen_at + IDLE_MS <= now) return AUTH.UNAUTHORIZED;
    this.database.getDatabase().prepare('UPDATE admin_sessions SET last_seen_at = ? WHERE token_hash = ?').run(now, hash(token)); return row;
  }
  csrf(session: SessionRow, proof: string | undefined): boolean { if (!proof) return false; return timingSafeEqual(Buffer.from(session.csrf_hash), Buffer.from(hash(proof))); }
  logout(token: string): void { this.database.getDatabase().prepare('UPDATE admin_sessions SET revoked_at = ? WHERE token_hash = ?').run(this.clock.now(), hash(token)); }
  private validCredential(): boolean { const [algorithm, cost, blockSize, parallelization, salt, digest] = this.credential.split('$'); const N = Number(cost); const r = Number(blockSize); const p = Number(parallelization); return algorithm === 'scrypt' && Number.isSafeInteger(N) && N > 1 && (N & (N - 1)) === 0 && Number.isSafeInteger(r) && r > 0 && Number.isSafeInteger(p) && p > 0 && Buffer.from(salt ?? '', 'base64').length > 0 && Buffer.from(digest ?? '', 'base64').length > 0; }
  private matches(password: string): boolean { try { if (!this.validCredential()) return false; const [, cost, blockSize, parallelization, salt, digest] = this.credential.split('$') as [string, string, string, string, string, string]; const candidate = scryptSync(password, Buffer.from(salt, 'base64'), Buffer.from(digest, 'base64').length, { N: Number(cost), r: Number(blockSize), p: Number(parallelization), maxmem: 32 * 1024 * 1024 }); return timingSafeEqual(candidate, Buffer.from(digest, 'base64')); } catch { return false; } }
}

export { AUTH };
