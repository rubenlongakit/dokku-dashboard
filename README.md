# dokku-dashboard
Custom Dokku dashboard with SSH key management and setup instructions

## Setup

```sh
npm install
cp .env.example .env   # edit values, then export them
export $(grep -v '^#' .env | xargs) && npm start
```

The server SSHes to your Dokku host (`DOKKU_SSH_TARGET`) with `SSH_KEY_PATH`. Use `root@host` for SSH key management, `dokku@host` for apps only. The dashboard uses HTTP basic auth (`DASHBOARD_USER`/`DASHBOARD_PASSWORD`); serve it over HTTPS.

## Features
- List / create / destroy apps
- Create an app from a GitHub repository: pick a repo and branch, and Dokku clones and builds it (`git:sync --build`). Needs `GITHUB_TOKEN` in `.env` (private repos are cloned with it via `dokku git:auth`, which stores the token on the Dokku host).
- Manage opens on its own page with a Back button (apps and databases)
- Per-app management: status, URLs, restart/start/stop/rebuild, environment variables, logs
- PostgreSQL databases: create / destroy, info, info/connection string, restart, expose/unexpose, logs, backup (download dump) and restore (import), link / unlink to apps (requires the [dokku-postgres](https://github.com/dokku/dokku-postgres) plugin: `sudo dokku plugin:install https://github.com/dokku/dokku-postgres.git`)
- Per-app deploy instructions (git remote, push, GitHub Actions snippet)
- Per-app domains (add / remove)
- Let's Encrypt HTTPS: enable / renew / disable, global account email, auto-renew (requires the [dokku-letsencrypt](https://github.com/dokku/dokku-letsencrypt) plugin: `sudo dokku plugin:install https://github.com/dokku/dokku-letsencrypt.git`)
- Updates tab: check for new commits, pull latest (`git pull --ff-only`, runs `npm install` if dependencies changed) and restart. The git checkout must be able to pull non-interactively (e.g. a deploy key via `git config core.sshCommand`), and the restart relies on the systemd unit's `Restart=always`.
- List / add / remove SSH keys
