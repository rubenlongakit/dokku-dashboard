# dokku-dashboard
Custom Dokku dashboard with SSH key management and setup instructions

## Setup

Fresh Ubuntu server (Dokku + dashboard + HTTPS): see [docs/INSTALL.md](docs/INSTALL.md).

```sh
npm install
cp .env.example .env   # edit values, then export them
export $(grep -v '^#' .env | xargs) && npm start
```

The server SSHes to your Dokku host (`DOKKU_SSH_TARGET`) with `SSH_KEY_PATH`. Use `root@host` for SSH key management, `dokku@host` for apps only. The dashboard uses HTTP basic auth (`DASHBOARD_USER`/`DASHBOARD_PASSWORD`); serve it over HTTPS.

## Features
- List / create / destroy apps
- Linking a Postgres database sets `sslmode` on the app's `DATABASE_URL`. Dokku's Postgres uses a self-signed certificate, so strict TLS clients fail without it. Pick `require` for libpq clients (Python/psycopg2, Rails, Go) or `no-verify` for Node.js (libpq rejects `no-verify`). The default for new links and for create-from-GitHub is `require`; override with `DATABASE_SSLMODE`.
- Create from GitHub can set a custom domain (`domains:set`, replacing the default one) before the first deploy; point its DNS A record at the server, then enable HTTPS on the Manage page.
- Create from GitHub streams the build log live and can create and link a Postgres database (`DATABASE_URL`) before the first deploy, or link an existing one.
- Create an app from a GitHub repository: pick a repo and branch, and Dokku clones and builds it (`git:sync --build`). Needs `GITHUB_TOKEN` in `.env` (private repos are cloned with it via `dokku git:auth`, which stores the token on the Dokku host).
- Auto deploy on push: enable it per app (repo + branch) on the Manage page, then add a GitHub push webhook to `https://<dashboard>/api/webhooks/github` (content type `application/json`, secret = `GITHUB_WEBHOOK_SECRET` from `.env`). If `PUBLIC_URL`, `GITHUB_TOKEN` and `GITHUB_WEBHOOK_SECRET` are all set, the webhook is created on the repo automatically when auto deploy is enabled (and removed when disabled, unless another app uses the same repo); the token then also needs `admin:repo_hook` (classic) or Webhooks read/write (fine-grained). Each push to that branch runs `git:sync --build`; deploys are serialized per app. The webhook endpoint is the only unauthenticated route and is protected by the HMAC signature, so the dashboard must be reachable from GitHub. Settings are stored in `autodeploy.json`.
- Watch paths: on an auto-deploy app, list the folders/files/patterns (`src/`, `package.json`, `*.js`, `src/**`) that should trigger a rebuild. A webhook push whose commits touch none of them is skipped (shown as "Last push skipped"). An Ignore box lists patterns that never trigger a rebuild even inside a watched folder (`docs/`, `*.md`); `!pattern` in the watch list still works too. Empty lists = every push deploys. Pushes with no or 20+ commits always deploy, and Deploy now / Redeploy always build.
- Create from GitHub reads `.env.example` (also `.env.sample`, `.env.template`, `example.env`, `.env.dist`) from the repo and prefills an editable variables box. Secret-looking keys (`JWT_SECRET`, `API_KEY`, `*_TOKEN`, ...) with empty or placeholder values get a random value, `*_ENV=development` becomes `production`, and `PORT`/`DATABASE_URL` (when a database is chosen) are skipped. Variables are set before the first build.
- When a database is chosen on create, it always wins: `DATABASE_URL` is dropped from the variables box (Dokku refuses to link otherwise), and declared `DB_HOST`/`DB_PORT`/`DB_USER`/`DB_PASSWORD`/`DB_NAME` (also `DATABASE_*`, `POSTGRES_*`, `PG*` variants) are filled from the linked database.
- On create, the database link picks `sslmode` automatically: `no-verify` when the repo has a `package.json` (Node's `pg` rejects Dokku Postgres' self-signed cert otherwise), else `require`. Setting `DATABASE_SSLMODE` overrides this.
- Server tab: live CPU/memory/disk meters plus a System details table (OS, kernel, CPU model, memory, swap, Docker and Dokku versions, app count, network addresses, disks, Dokku plugins), cached 10 minutes.
- Environment: the Set variable form has a Generate button that fills in a random 64-character hex secret (for `JWT_SECRET`, `SECRET_KEY`, etc.).
- Redeploy: if creating an app from GitHub fails after the app was created (or it is otherwise undeployed), a Redeploy button appears on the create page, the apps list and the Manage Deploy tab. It re-runs `git:sync --build` using the remembered repo/branch (saved in `deploys.json`); domain and database setup are not repeated.
- Deploy duration: deploys started from the dashboard (create from GitHub, auto deploy, Deploy now) are timed, and the apps list shows e.g. "deployed 2h ago, took 1m 12s". Direct `git push` deploys aren't timed (only "deployed X ago"). Saved in `deploys.json`.
- Database migrations: on an app's Manage page, save and run the app's migration command (e.g. `npm run migrate:prod`) with `dokku run` in a one-off container (it gets the app's env, including `DATABASE_URL`), with live output and the last result. Commands are plain words only (no shell operators). Saved in `migrations.json`.
- Deploy speed: the Manage Deploy tab has a Deploy speed card to tune Dokku's zero-downtime checks per app (`DOKKU_CHECKS_WAIT`, `DOKKU_CHECKS_TIMEOUT`, `DOKKU_CHECKS_ATTEMPTS`, set with `--no-restart`), apply a Fast preset, or skip the checks entirely (`checks:disable`). Applies from the next deploy.
- Benchmark tab: runs CPU (1 core and all cores), memory, disk and network tests on the server hosting the dashboard (~30s) and keeps the last 10 results, comparing the latest with the previous run. Disk tests use `dd` with direct I/O (page cache bypassed) on `/var/lib/dokku` (or the dashboard data directory): sequential write/read speed plus 4K synced write and 4K read IOPS and latency. Network measures latency and download speed against Cloudflare's speed endpoint. Saved in `benchmarks.json`.
- Environment variables are masked by default; each row has Show/Hide, Copy (to clipboard) and Edit (loads the key and value into the Set variable form).
- Memory limit: the Manage Deploy tab has a Memory limit card (`resource:limit --memory`, e.g. `512m` or `1g`; empty clears it with `resource:limit-clear`), with an optional restart to apply it right away.
- Resource usage graphs: the Manage Overview tab charts each app's CPU (100% = one core) and memory over 1h/6h/24h with the peak marked. The dashboard samples `docker stats` every 15s and keeps per-minute peaks for 24h in `usage.json` (survives restarts; history starts when this version is first run). Needs `DOKKU_SSH_TARGET` to be a user that can run docker (e.g. `root@localhost`), not `dokku@`.
- Database memory tuning: the database page has a Memory tuning card to set PostgreSQL `shared_buffers` (e.g. `512MB`; empty = default). It is stored in the service's config options (other options are kept) and applied with `postgres:upgrade --config-options`, which recreates the container briefly (data is kept). Only PostgreSQL is supported by the dashboard, so there is no MySQL `innodb_buffer_pool_size`.
- Manage opens on its own page with a Back button (apps and databases)
- Per-app management: status, URLs, restart/start/stop/rebuild, environment variables, logs
- PostgreSQL databases: create / destroy, info, info/connection string, restart, expose/unexpose, logs, backup (download dump) and restore (import), link / unlink to apps (requires the [dokku-postgres](https://github.com/dokku/dokku-postgres) plugin: `sudo dokku plugin:install https://github.com/dokku/dokku-postgres.git`)
- Per-app deployment history on the Manage Overview tab: when, trigger, result, how long it took, and the build log of the last 10 deploys started from the dashboard (create, Redeploy, Deploy now, auto deploy). While a deploy is running and you are on the page, its log streams live. Direct `git push` deploys are not recorded. Stored in `deploys.json`.
- Per-app domains (add / remove)
- Let's Encrypt HTTPS: enable / renew / disable, global account email, auto-renew (requires the [dokku-letsencrypt](https://github.com/dokku/dokku-letsencrypt) plugin: `sudo dokku plugin:install https://github.com/dokku/dokku-letsencrypt.git`)
- Server tab: live CPU, memory, disk, load, uptime and Dokku version of the host running the dashboard (assumes the dashboard runs on the Dokku server).
- Self auto-update: with `AUTO_UPDATE=true`, a push to the dashboard's own repo (and checked-out branch) triggers `git pull`, `npm install` if needed, and `sudo -n systemctl restart dokku-dashboard` (unit name via `SERVICE_NAME`; the service user needs passwordless sudo for it, e.g. `echo 'USER ALL=(root) NOPASSWD: /usr/bin/systemctl restart dokku-dashboard' | sudo tee /etc/sudoers.d/dokku-dashboard`, not needed when running as root; if sudo fails the process exits and `Restart=always` restarts it). Add a GitHub webhook on this repo (Settings → Webhooks): payload URL `<PUBLIC_URL>/api/webhooks/github`, content type `application/json`, secret = `GITHUB_WEBHOOK_SECRET`, event: push.
- List / add / remove SSH keys
