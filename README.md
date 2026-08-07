# Job Monitor

Job Monitor discovers embedded software and firmware roles from ATS, RSS, and API sources, filters them, stores results in SQLite, and sends Telegram notifications. It also provides a password-protected local admin UI for managed configuration revisions.

## Quick Start

Requires Node.js >= 22.12 and pnpm (Corepack supplies the pinned pnpm version).

```bash
git clone https://github.com/CodeCrellan/job-monitor.git
cd job-monitor
corepack enable
pnpm install --frozen-lockfile
cp .env.example .env
mkdir -p secrets
node -e "const { randomBytes, scryptSync } = require('node:crypto'); const salt = randomBytes(16); const hash = scryptSync(process.argv[1], salt, 32, { N: 16384, r: 8, p: 1, maxmem: 32 * 1024 * 1024 }); console.log(['scrypt', 16384, 8, 1, salt.toString('base64'), hash.toString('base64')].join('$'))" 'choose-a-long-password' > secrets/admin-password-hash
```

Set `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, and the absolute host path to `secrets/admin-password-hash` as `ADMIN_PASSWORD_HASH_FILE` in `.env`. Then build and run:

```bash
pnpm run build
pnpm start
```

The service starts an immediate RSS cycle, schedules later cycles, and serves the admin UI at `http://127.0.0.1:3000/admin` by default.

## Configuration

YAML files in `config/` define the initial runtime configuration:

| File | Purpose |
| --- | --- |
| `companies.yaml` | Greenhouse, Lever, and Ashby company identifiers. |
| `filters.yaml` | Required, `matchAll`, bonus, excluded, experience, and location filters. |
| `config.yaml` | Cron schedules, Telegram enablement, SQLite path, and retention. |

`matchAll` requires every group to match; entries within one group are alternatives:

```yaml
required:
  - embedded
matchAll:
  - [CAN, UDS, CAN bus, CAN FD]
bonus:
  - zephyr
excluded:
  - sales
experience:
  enabled: true
  maxYears: 3
location:
  enabled: true
  userCountry: "MX"
  allowRemote: false
  allowVisaSponsorship: false
```

YAML bootstraps an empty database once. Afterwards, the SQLite revision history is authoritative.

## Admin UI

The password-protected admin UI has four runtime states, not four persistent tabs. Only Configuration and History are directly navigable; Login and Conflict appear when their conditions apply.

| State | Route or condition | Operator behavior |
| --- | --- | --- |
| Login | Unauthenticated `GET /admin` | Shows the sign-in form. |
| Configuration | Authenticated `GET /admin` | Edit Greenhouse, Lever, and Ashby company identifiers plus required, bonus, and excluded monitoring filters. |
| Conflict | A configuration submission uses a stale revision | Review the latest configuration, then retry the intended change. |
| History / restore | Authenticated `GET /admin/history` | Review immutable revisions and confirm a restore; a restore creates a new immutable revision. |

To reproduce a conflict, sign in in two browser tabs, save a change in the first tab, then submit a change from the second tab without reloading it. The second tab receives the Conflict state rather than overwriting the newer revision.

The Configuration view also shows server-owned read-only context: `matchAll`, experience and location settings, and revision metadata. It never renders secrets or operational values, including Telegram credentials, the admin password-hash path, session/CSRF values, database path, schedules, or retention settings.

Further navigation and UI/UX improvements will be planned separately.

## Admin Security

`ADMIN_PASSWORD_HASH_FILE` is required and must contain the generated scrypt credential hash. The admin server binds to `127.0.0.1:3000` unless `ADMIN_HOST` and `ADMIN_PORT` override it. Keep it private behind a TLS proxy if it must be remotely reachable.

Mutating admin requests require the configured origin (`ADMIN_ALLOWED_ORIGIN`, default `https://admin.local`), an authenticated session, and a CSRF token. Set `ADMIN_ALLOWED_ORIGIN` to the exact public origin when using a proxy.

## Environment

| Variable | Default | Purpose |
| --- | --- | --- |
| `TELEGRAM_BOT_TOKEN` | required when Telegram is enabled | Telegram bot token. |
| `TELEGRAM_CHAT_ID` | required when Telegram is enabled | Notification destination. |
| `ADMIN_PASSWORD_HASH_FILE` | required | Absolute path to the scrypt credential hash. |
| `ADMIN_HOST` | `127.0.0.1` | Admin server bind address. |
| `ADMIN_PORT` | `3000` | Admin server port. |
| `ADMIN_ALLOWED_ORIGIN` | `https://admin.local` | Exact allowed origin for admin mutations. |
| `DB_PATH` | `./data/jobs.db` | SQLite database location. |
| `RETENTION_DAYS` | `90` | Number of days to retain jobs. |
| `SHUTDOWN_TIMEOUT_MS` | application default | Graceful shutdown drain timeout. |

## Commands

| Command | Purpose |
| --- | --- |
| `pnpm run dev` | Run the TypeScript service in watch mode. |
| `pnpm run build` | Type-check, compile TypeScript, and build the Astro admin UI. |
| `pnpm start` | Run the built production service. |
| `./start.sh` | Start `pnpm start` in a detached `tmux` session. Build first. |
| `pnpm test` | Run Vitest in watch mode. |
| `pnpm test:run` | Run the test suite once. |
| `pnpm run test:e2e:admin` | Run Playwright admin UI evidence across desktop, tablet, and mobile Chromium projects. |
| `pnpm exec playwright install chromium` | Install the Chromium browser required by the admin E2E suite. |
| `pnpm run typecheck` | Type-check without emitting files. |
| `pnpm run lint` | Lint source files. |

## Docker Compose

Compose is the supported persistent deployment. It keeps SQLite data and revision history in the `job-monitor-data` volume, exposes the admin service only on `127.0.0.1:3000`, and uses a read-only password-hash mount.

```bash
cp .env.example .env
# Set Telegram values and an absolute host ADMIN_PASSWORD_HASH_FILE in .env.
docker compose up --build -d
curl --fail http://127.0.0.1:3000/health/live
curl --fail http://127.0.0.1:3000/health/ready
docker compose logs -f
docker compose stop
```

`/health/live` reports that the process is running. `/health/ready` additionally requires valid persisted configuration, a healthy database, and an accepting scheduler. On `docker compose stop`, the service stops accepting work, drains active work, and closes SQLite; a drain timeout exits nonzero.

The production admin build serves its bundled IBM Plex Sans font at `/fonts/IBMPlexSans-Variable.woff2`; the admin Playwright suite waits for that font before taking visual snapshots.

## Sources And Filters

The monitor reads Greenhouse, Lever, Ashby, RemoteOK, WeWorkRemotely, Jobicy, and freehire.dev. ATS sources use `companies.yaml`; general RSS/API sources are not restricted to that list. Jobs are deduplicated by title, company, and URL before Telegram delivery.

## License

MIT
