# Install on a fresh Ubuntu server

Steps for a new Ubuntu LTS server (written for 26.04). Run everything as root (or prefix with `sudo`).
Replace `example.com` with your domain and `dash.example.com` with the dashboard hostname. Create DNS A records for `example.com`, `*.example.com` and `dash.example.com` pointing at the server first.

## 1. Prepare the server

```sh
apt update && apt -y upgrade
apt -y install git curl ufw
ufw allow OpenSSH && ufw allow 80 && ufw allow 443 && ufw --force enable
reboot   # if the upgrade installed a new kernel
```

## 2. Install Dokku

Copy the current install commands from <https://dokku.com/docs/getting-started/installation/> (they pin the latest release, which changes over time). They look like:

```sh
wget -NP . https://dokku.com/install/<version>/bootstrap.sh
DOKKU_TAG=<version> bash bootstrap.sh
```

Check that your Ubuntu release is listed as supported on that page before installing. Then:

```sh
# let your own SSH key push to Dokku
cat ~/.ssh/authorized_keys | dokku ssh-keys:add admin
# apps get <app>.example.com automatically
dokku domains:set-global example.com
# plugins used by the dashboard
dokku plugin:install https://github.com/dokku/dokku-postgres.git postgres
dokku plugin:install https://github.com/dokku/dokku-letsencrypt.git
dokku letsencrypt:set --global email you@example.com
dokku letsencrypt:cron-job --add
```

## 3. Install Node.js

```sh
apt -y install nodejs npm
node -v   # must be 18 or newer
```

## 4. Install the dashboard

```sh
git clone https://github.com/rubenlongakit/dokku-dashboard.git /opt/dokku-dashboard
# private repo: use `gh auth login` first, or a deploy key
cd /opt/dokku-dashboard
npm install --omit=dev
```

Create a key the dashboard uses to SSH into this same server (root is needed for SSH key management, Postgres and usage graphs):

```sh
ssh-keygen -t ed25519 -N "" -f /opt/dokku-dashboard/id_dash
cat /opt/dokku-dashboard/id_dash.pub >> /root/.ssh/authorized_keys
chmod 600 /opt/dokku-dashboard/id_dash
ssh -i /opt/dokku-dashboard/id_dash -o StrictHostKeyChecking=accept-new root@localhost dokku version
```

Create `/opt/dokku-dashboard/.env` (see `.env.example` for all options):

```sh
DOKKU_SSH_TARGET=root@localhost
SSH_KEY_PATH=/opt/dokku-dashboard/id_dash
DASHBOARD_USER=admin
DASHBOARD_PASSWORD=<long random password: openssl rand -base64 24>
PORT=3000
GITHUB_TOKEN=<optional, enables Create from GitHub>
PUBLIC_URL=https://dash.example.com
```

```sh
chmod 600 /opt/dokku-dashboard/.env
```

## 5. Run it as a service

`/etc/systemd/system/dokku-dashboard.service`:

```ini
[Unit]
Description=Dokku dashboard
After=network-online.target docker.service

[Service]
WorkingDirectory=/opt/dokku-dashboard
EnvironmentFile=/opt/dokku-dashboard/.env
ExecStart=/usr/bin/node server.js
Restart=always

[Install]
WantedBy=multi-user.target
```

```sh
systemctl daemon-reload
systemctl enable --now dokku-dashboard
systemctl status dokku-dashboard --no-pager
```

## 6. Serve it over HTTPS

The dashboard uses basic auth, so it must not be reachable over plain HTTP. Dokku already installs nginx; add a proxy for the dashboard and get a certificate:

```sh
cat > /etc/nginx/conf.d/dashboard.conf <<'EOF'
server {
  listen 80;
  server_name dash.example.com;
  location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_buffering off;   # live deploy logs
    proxy_read_timeout 1h;
  }
}
EOF
nginx -t && systemctl reload nginx
apt -y install certbot python3-certbot-nginx
certbot --nginx -d dash.example.com
```

Open `https://dash.example.com` and sign in with `DASHBOARD_USER` / `DASHBOARD_PASSWORD`.

## 7. HTTPS for apps on the global domain

Let's Encrypt certificates are issued per app (HTTP-01 challenge), so each app at `<app>.example.com` gets its own certificate. This needs the DNS wildcard record from the top of this guide and ports 80 and 443 open, and step 2 must be done (`letsencrypt:set --global email ...` and the cron job, which renews certificates automatically).

In the dashboard: open the app, go to **Domains & HTTPS** and click enable HTTPS. Or on the server:

```sh
dokku letsencrypt:enable <app>
dokku letsencrypt:list          # shows expiry and renewal time
```

To turn it on for every existing app at once:

```sh
dokku letsencrypt:enable --all   # check `dokku letsencrypt:help` on your version if this flag is missing
```

Notes:
- `example.com` itself (the bare global domain) has no app until you point one at it: `dokku domains:add <app> example.com`, then enable HTTPS for that app again so the certificate covers it.
- Let's Encrypt wildcard certificates (`*.example.com`) need a DNS challenge and are not what the plugin does by default. Per-app certificates are the simple route; they are limited to about 50 new certificates per week per registered domain.
- If enabling fails, check that the app's DNS record resolves to this server and that `dokku domains:report <app>` lists the hostname.
- The dashboard itself (`dash.example.com`) is covered by certbot in step 6, not by this plugin.

## 8. Optional

- Auto-update: set `AUTO_UPDATE=true`, `GITHUB_WEBHOOK_SECRET` and a push webhook to `https://dash.example.com/api/webhooks/github`.
- Add swap if the server has under 2 GB of RAM, because builds are memory hungry:
  `fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile && echo '/swapfile none swap sw 0 0' >> /etc/fstab`

## Troubleshooting

- Dashboard shows errors: `journalctl -u dokku-dashboard -f`
- Check the SSH link: `ssh -i /opt/dokku-dashboard/id_dash root@localhost dokku version`
