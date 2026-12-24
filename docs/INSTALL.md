# Install on a fresh Ubuntu server

Steps for a new Ubuntu LTS server (written for 26.04). Run everything as root (or prefix with `sudo`).
Replace `example.com` with your domain and `dash.example.com` with the dashboard hostname. Create DNS A records for `example.com`, `*.example.com` and `dash.example.com` pointing at the server first.

## 0. Install Ubuntu Server 26.04 LTS

Sized for one machine running both apps and databases: Core i5-12400 (6 cores / 12 threads), 36 GB RAM, 256 GB disk. Back up anything on the disk first, the installer wipes it.

**BIOS/UEFI (before installing)**
- Boot mode UEFI; Secure Boot can stay on.
- Set "Restore on AC power loss" to **Power On**, so the server comes back after an outage.
- Enable XMP/EXPO only if the RAM is stable with it; run a memtest if the machine is new.
- Use a UPS if you can: databases dislike sudden power loss.

**Installer** (write the *Ubuntu Server* ISO from ubuntu.com to a USB stick and boot it)
1. Language and keyboard: your choice. Installation type: **Ubuntu Server** (not minimized).
2. Network: use a **static IP**, or a DHCP reservation on your router, so DNS and port forwards never break. Note the address.
3. Storage: choose **Custom storage layout**, wipe the whole disk, then create:
   - EFI partition (ESP), 1 GB, FAT32, mounted at `/boot/efi`
   - `/boot` partition, 2 GB, ext4
   - an LVM volume group on the rest, with one logical volume for `/`: **about 220 GB, ext4**. Leave ~20 GB free in the volume group for snapshots or later growth.
   - **No separate swap partition and no disk encryption.** Encryption means typing a passphrase after every reboot; a swap file is set up below.
   - Why one big `/`: Docker images, build cache, app data and Postgres data all grow together, and several small partitions fill up unpredictably. ext4 (or XFS) works well with Docker's `overlay2` driver. The default guided LVM layout only allocates about half of the disk to `/`, so do not accept it unchanged.
4. Profile: a hostname such as `dokku` and a normal admin user with a strong password.
5. SSH: tick **Install OpenSSH server** and **import your SSH key from GitHub**. Select no featured snaps (Dokku installs Docker itself).
6. Finish, remove the USB stick, reboot, then log in over SSH from your computer.

If you accepted the guided LVM layout, grow the root volume to use the free space:

```sh
lvextend -r -L 220G /dev/ubuntu-vg/ubuntu-lv   # -r also resizes the filesystem
df -h /
```

## 1. Prepare and tune the server

```sh
apt update && apt -y upgrade
apt -y install git curl ufw fail2ban chrony unattended-upgrades
timedatectl set-timezone UTC          # or your timezone
dpkg-reconfigure -plow unattended-upgrades   # answer Yes: automatic security updates
ufw allow OpenSSH && ufw allow 80 && ufw allow 443 && ufw --force enable
```

**SSH hardening.** Once key login works from your computer, disable passwords. Test from a second terminal so you cannot lock yourself out:

```sh
echo 'PasswordAuthentication no' > /etc/ssh/sshd_config.d/10-hardening.conf
systemctl reload ssh
```

**Swap (8 GB).** With 36 GB RAM, swap is only a safety net:

```sh
fallocate -l 8G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
echo '/swapfile none swap sw 0 0' >> /etc/fstab
```

**Kernel and limits.** Good defaults for Docker, Postgres and many containers:

```sh
cat > /etc/sysctl.d/99-dokku.conf <<'EOF'
vm.swappiness = 10
vm.max_map_count = 262144
fs.inotify.max_user_watches = 524288
fs.inotify.max_user_instances = 1024
fs.file-max = 2097152
net.core.somaxconn = 4096
net.ipv4.ip_local_port_range = 10240 65535
EOF
sysctl --system
```

**Docker log rotation.** Without it, container logs grow until the disk is full. Create the file *before* installing Dokku:

```sh
mkdir -p /etc/docker
cat > /etc/docker/daemon.json <<'EOF'
{
  "log-driver": "json-file",
  "log-opts": { "max-size": "10m", "max-file": "3" },
  "live-restore": true
}
EOF
```

If Docker is already installed, run `systemctl restart docker` afterwards (containers stop briefly).

**Disk hygiene (256 GB fills up with old images).** A weekly cleanup; `fstrim.timer` (SSD trim) is already enabled by default on Ubuntu:

```sh
cat > /etc/cron.weekly/docker-prune <<'EOF'
#!/bin/sh
docker image prune -af --filter "until=168h"
docker builder prune -af --filter "until=168h"
EOF
chmod +x /etc/cron.weekly/docker-prune
systemctl status fstrim.timer --no-pager | head -3
```

**Memory plan for 36 GB** (apps and databases on the same box). Keep about 4 GB for the OS and dashboard, give Postgres a share, and cap apps so one runaway app cannot starve the database:

| Use | Budget |
| --- | --- |
| Ubuntu, Docker, nginx, dashboard | ~4 GB |
| PostgreSQL `shared_buffers` | 6 to 8 GB |
| Page cache (what Postgres `effective_cache_size` assumes) | ~16 GB, uses free memory automatically |
| Apps | ~12 GB total; set a memory limit per app in the dashboard (Manage > Deploy > Memory limit) |

The 12400 has 6 cores / 12 threads, so several busy apps plus Postgres fit well. Docker uses all cores by default; no CPU tuning is needed. Cap a CPU-hungry app with `dokku resource:limit --cpu 2 <app>`.

Reboot now if the upgrade installed a new kernel: `reboot`.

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
dokku plugin:install https://github.com/dokku/dokku-redis.git redis
dokku plugin:install https://github.com/dokku/dokku-letsencrypt.git
dokku letsencrypt:set --global email you@example.com
dokku letsencrypt:cron-job --add
```

### PostgreSQL settings for this server

After creating a database (`dokku postgres:create <name>`, or in the dashboard), apply settings sized for 36 GB of RAM shared with apps. The dashboard's **Memory tuning** card sets `shared_buffers` and keeps the other options, so they work together:

```sh
dokku postgres:upgrade <name> --config-options "-c shared_buffers=8GB -c effective_cache_size=20GB -c work_mem=32MB -c maintenance_work_mem=1GB -c max_connections=150 -c random_page_cost=1.1 -c effective_io_concurrency=200 -c checkpoint_completion_target=0.9 -c wal_compression=on"
```

`random_page_cost=1.1` and `effective_io_concurrency=200` assume an SSD or NVMe disk. This recreates the container briefly; the data is kept. With several databases, split `shared_buffers` between them (about 8 GB in total). Use the dashboard's **Benchmark** tab to check disk speed.

Back up off the server: the single disk is a single point of failure. Use scheduled backups to S3-compatible storage (`dokku postgres:backup-auth` and `dokku postgres:backup-schedule`, see the plugin README) or download dumps from the dashboard.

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

- Auto-update the dashboard from GitHub on every push: see section 9.

## 9. Auto-update the dashboard on every push

When you push to the dashboard's own GitHub repo, GitHub calls the dashboard's webhook; the dashboard runs `git pull --ff-only` in `/opt/dokku-dashboard`, runs `npm install` if `package.json` changed, and restarts itself if server code changed (front-end-only changes need no restart). It only updates when the pushed branch is the branch checked out on the server.

**1. Let the server pull without a password** (needed if the repo is private). Use a read-only deploy key:

```sh
ssh-keygen -t ed25519 -N "" -f /root/.ssh/dash_deploy
cat /root/.ssh/dash_deploy.pub     # add under repo > Settings > Deploy keys (leave "Allow write access" off)
cat >> /root/.ssh/config <<'EOF'
Host github.com
  IdentityFile /root/.ssh/dash_deploy
  IdentitiesOnly yes
EOF
cd /opt/dokku-dashboard
git remote set-url origin git@github.com:rubenlongakit/dokku-dashboard.git
git pull --ff-only    # must succeed without prompts (accept the GitHub host key the first time)
```

The remote must stay a `github.com` URL; the dashboard reads the repo name from it. HTTPS with a token in the URL also works, but a deploy key is safer.

**2. Configure the dashboard.** Generate a secret with `openssl rand -hex 20` and add to `/opt/dokku-dashboard/.env`:

```sh
AUTO_UPDATE=true
GITHUB_WEBHOOK_SECRET=<the secret>
PUBLIC_URL=https://dash.example.com
# SERVICE_NAME=dokku-dashboard   # only if your systemd unit has another name
```

```sh
systemctl restart dokku-dashboard
```

**3. Add the webhook on GitHub.** In the repo go to Settings > Webhooks > Add webhook:
- Payload URL: `https://dash.example.com/api/webhooks/github`
- Content type: `application/json`
- Secret: the same secret as in `.env`
- Events: **Just the push event**

Or with the GitHub CLI:

```sh
gh api repos/rubenlongakit/dokku-dashboard/hooks -f name=web -F active=true -f 'events[]=push' \
  -f 'config[url]=https://dash.example.com/api/webhooks/github' -f 'config[content_type]=json' -f 'config[secret]=<the secret>'
```

The webhook endpoint is the only route without basic auth; it is protected by the HMAC signature, so keep the secret private and make sure `https://dash.example.com` is reachable from the internet (GitHub must be able to call it).

**4. Test it.** Push a small change to the branch the server has checked out (`git -C /opt/dokku-dashboard branch --show-current`). Then:

```sh
journalctl -u dokku-dashboard -n 20 --no-pager | grep auto-update
```

You should see `auto-update: pulled` (plus `, restarting` for server changes). GitHub's Settings > Webhooks > Recent deliveries shows each call; a `ping` returns `pong`.

**Troubleshooting**
- `401 Bad signature`: the webhook secret differs from `GITHUB_WEBHOOK_SECRET`.
- `503 ... not configured`: `GITHUB_WEBHOOK_SECRET` is missing from `.env`, or the service was not restarted.
- Nothing in the log: the pushed branch differs from the server's checked-out branch, `AUTO_UPDATE` is not `true`, or the `origin` URL is not on github.com.
- `auto-update failed: ... --ff-only`: the server's copy has local commits or edits that block a fast-forward. Check `git -C /opt/dokku-dashboard status`; if nothing there matters, `git reset --hard origin/<branch>`.
- If the restart via `sudo systemctl` fails, the dashboard exits and systemd restarts it (the unit has `Restart=always`).

## Troubleshooting

- Dashboard shows errors: `journalctl -u dokku-dashboard -f`
- Check the SSH link: `ssh -i /opt/dokku-dashboard/id_dash root@localhost dokku version`
