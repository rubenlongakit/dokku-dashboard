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
- Per-app management: status, URLs, restart/start/stop/rebuild, environment variables, logs
- PostgreSQL databases: create / destroy, info, info/connection string, restart, expose/unexpose, logs, backup (download dump) and restore (import), link / unlink to apps (requires the [dokku-postgres](https://github.com/dokku/dokku-postgres) plugin: `sudo dokku plugin:install https://github.com/dokku/dokku-postgres.git`)
- Per-app deploy instructions (git remote, push, GitHub Actions snippet)
- Per-app domains (add / remove)
- Let's Encrypt HTTPS: enable / renew / disable, global account email, auto-renew (requires the [dokku-letsencrypt](https://github.com/dokku/dokku-letsencrypt) plugin: `sudo dokku plugin:install https://github.com/dokku/dokku-letsencrypt.git`)
- List / add / remove SSH keys
