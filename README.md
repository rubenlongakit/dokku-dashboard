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
- Per-app deploy instructions (git remote, push, GitHub Actions snippet)
- List / add / remove SSH keys
