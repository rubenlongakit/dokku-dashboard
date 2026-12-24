const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile, spawn } = require('child_process');

const {
  DOKKU_SSH_TARGET,
  DOKKU_HOST = DOKKU_SSH_TARGET ? DOKKU_SSH_TARGET.split('@').pop() : 'dokku.example.com',
  SSH_KEY_PATH,
  DASHBOARD_USER = 'admin',
  DASHBOARD_PASSWORD,
  GITHUB_TOKEN,
  GITHUB_WEBHOOK_SECRET,
  PUBLIC_URL,
  DATA_FILE = path.join(__dirname, 'autodeploy.json'),
  PORT = 3000,
} = process.env;

if (!DASHBOARD_PASSWORD || !DOKKU_SSH_TARGET) {
  console.error('DASHBOARD_PASSWORD and DOKKU_SSH_TARGET are required');
  process.exit(1);
}

const APP_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const AUTO_UPDATE = /^(1|true|yes)$/i.test(process.env.AUTO_UPDATE || '');
const building = new Set(); // apps being created/deployed from GitHub
const SVC_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;
const ENV_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DOMAIN_RE = /^(?=.{1,253}$)(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const KEY_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const PUBKEY_RE = /^(ssh-(rsa|ed25519)|ecdsa-sha2-nistp\d+|sk-[a-z0-9@.-]+) [A-Za-z0-9+/=]+( [^\r\n]*)?$/;

// Reuse one SSH connection for all commands: a fresh ssh handshake per command costs far more CPU (on both ends)
// than the dokku command itself. The control socket lives in a private directory.
const SSH_MUX_DIR = path.join(os.tmpdir(), `dokku-dashboard-ssh-${process.getuid ? process.getuid() : 'u'}`);
try { fs.mkdirSync(SSH_MUX_DIR, { recursive: true, mode: 0o700 }); } catch {}

function sshArgsFor(args, raw = false) {
  // dokku@host forced command takes args directly; other users need the dokku binary
  const remote = raw || DOKKU_SSH_TARGET.startsWith('dokku@') ? args : ['dokku', ...args];
  const sshArgs = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'ControlMaster=auto', '-o', `ControlPath=${SSH_MUX_DIR}/%C`, '-o', 'ControlPersist=300', '-o', 'ServerAliveInterval=30'];
  if (SSH_KEY_PATH) sshArgs.push('-i', SSH_KEY_PATH);
  sshArgs.push(DOKKU_SSH_TARGET, '--', ...remote.map((a) => `'${a.replace(/'/g, "'\\''")}'`));
  return sshArgs;
}

function dokku(args, input, { timeout = 60000, combine = false, raw = false } = {}) {
  return new Promise((resolve, reject) => {
    const p = execFile('ssh', sshArgsFor(args, raw), { timeout, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) =>
      err ? reject(new Error(err.killed ? `Timed out after ${timeout / 1000}s: ${args.slice(0, 3).join(' ')}` : ((combine ? `${stdout}${stderr}`.trim() : stderr.trim()) || err.message))) : resolve(combine ? stdout + stderr : stdout)
    );
    p.stdin.on('error', () => {}); // ssh may exit before reading stdin; its exit status reports the failure
    p.stdin.end(input || '');
  });
}

// Runs a dokku command and passes its combined output to onData as it arrives (for long builds)
function dokkuStream(args, onData, timeout = 20 * 60 * 1000) {
  return new Promise((resolve, reject) => {
    const p = spawn('ssh', sshArgsFor(args));
    let tail = '';
    const onChunk = (d) => { const t = d.toString(); tail = (tail + t).slice(-600); onData(t); };
    p.stdout.on('data', onChunk);
    p.stderr.on('data', onChunk);
    p.stdin.on('error', () => {});
    p.stdin.end();
    const timer = setTimeout(() => p.kill(), timeout);
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('close', (code) => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(tail.trim() || `exited with code ${code}`)); });
  });
}

const safeEqual = (a, b) => {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
};

const app = express();

// Watch paths: a push only deploys when it changed a watched file. Patterns: `dir/` or `dir` (folder or file prefix), `*.js`, `src/**`, and `!pattern` to exclude.
const globRe = (g) => new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*') + '$');
function pathMatches(file, pattern) {
  const p = pattern.replace(/^\.?\//, '');
  if (p.includes('*')) return globRe(p).test(file) || (!p.includes('/') && globRe(p).test(file.split('/').pop()));
  const dir = p.replace(/\/+$/, '');
  return file === dir || file.startsWith(dir + '/');
}
const watched = (file, patterns, ignore = []) => {
  const inc = patterns.filter((x) => !x.startsWith('!')), exc = [...patterns.filter((x) => x.startsWith('!')).map((x) => x.slice(1)), ...ignore];
  return (!inc.length || inc.some((x) => pathMatches(file, x))) && !exc.some((x) => pathMatches(file, x));
};
// Changed files of a push, or null when GitHub did not list them all (no commits, or the 20-commit cap), in which case we deploy to be safe
function changedFiles(payload) {
  const commits = Array.isArray(payload.commits) ? payload.commits : [];
  if (!commits.length || commits.length >= 20 || payload.deleted) return null;
  return commits.flatMap((c) => [...(c.added || []), ...(c.modified || []), ...(c.removed || [])]);
}

// GitHub push webhook: authenticated by HMAC signature instead of basic auth, so it must come before the auth middleware.
app.post('/api/webhooks/github', express.raw({ type: '*/*', limit: '5mb' }), (req, res) => {
  if (!GITHUB_WEBHOOK_SECRET) return res.status(503).send('GITHUB_WEBHOOK_SECRET is not configured');
  const expected = 'sha256=' + crypto.createHmac('sha256', GITHUB_WEBHOOK_SECRET).update(req.body).digest('hex');
  if (!safeEqual(String(req.headers['x-hub-signature-256'] || ''), expected)) return res.status(401).send('Bad signature');
  const event = req.headers['x-github-event'];
  if (event === 'ping') return res.send('pong');
  if (event !== 'push') return res.status(202).send('ignored');
  let payload;
  try { payload = JSON.parse(req.body.toString()); } catch { return res.status(400).send('Bad payload'); }
  const repo = String(payload.repository && payload.repository.full_name || '').toLowerCase();
  const branch = String(payload.ref || '').replace(/^refs\/heads\//, '');
  const targets = Object.entries(loadAuto()).filter(([, c]) => c.repo.toLowerCase() === repo && c.branch === branch).map(([n]) => n);
  const files = changedFiles(payload), cfgs = loadAuto(), skipped = [], deploying = [];
  for (const n of targets) {
    const paths = cfgs[n].paths || [], ignore = cfgs[n].ignore || [];
    if ((paths.length || ignore.length) && files && !files.some((f) => watched(f, paths, ignore))) {
      cfgs[n].lastSkip = { at: new Date().toISOString(), files: files.length };
      skipped.push(n);
    } else { deploying.push(n); queueDeploy(n); }
  }
  if (skipped.length) saveAuto(cfgs);
  const self = AUTO_UPDATE && selfRepo === repo;
  if (self) autoUpdateSelf(branch);
  res.status(202).json({ deploying, skipped, selfUpdate: self });
});

app.use((req, res, next) => {
  const [scheme, token] = (req.headers.authorization || '').split(' ');
  if (scheme === 'Basic' && token) {
    const decoded = Buffer.from(token, 'base64').toString();
    const i = decoded.indexOf(':');
    if (i >= 0 && safeEqual(decoded.slice(0, i), DASHBOARD_USER) && safeEqual(decoded.slice(i + 1), DASHBOARD_PASSWORD)) return next();
  }
  res.set('WWW-Authenticate', 'Basic realm="dokku-dashboard"').status(401).send('Authentication required');
});
app.use(express.json({ limit: '256kb' }));
app.use(express.static('public'));

const wrap = (fn) => (req, res) => fn(req, res).catch((e) => res.status(500).json({ error: e.message }));
const lines = (s) => s.split('\n').map((l) => l.trim()).filter(Boolean);

app.get('/api/apps', wrap(async (req, res) => {
  const out = await dokku(['apps:list']);
  res.json(lines(out).filter((l) => !l.startsWith('=====>')));
}));

// One ps:report for all apps; cached briefly so several open dashboards don't multiply ssh calls
let statusCache = { at: 0, promise: null };
const appStatuses = () => {
  if (Date.now() - statusCache.at > 5000) {
    statusCache = { at: Date.now(), promise: dokku(['ps:report']).then((out) => {
      const result = {};
      let current = null;
      for (const l of lines(out)) {
        const m = l.match(/^=====> (\S+) ps information/);
        if (m) { current = result[m[1]] = {}; continue; }
        const i = l.indexOf(':');
        if (current && i > 0) current[l.slice(0, i).trim()] = l.slice(i + 1).trim();
      }
      return result;
    }) };
    statusCache.promise.catch(() => { statusCache.at = 0; });
  }
  return statusCache.promise;
};

// Durations of deploys started from the dashboard (from-github, auto deploy); direct `git push` deploys aren't timed
const DEPLOYS_FILE = path.join(path.dirname(DATA_FILE), 'deploys.json');
const loadDeploys = () => { try { return JSON.parse(fs.readFileSync(DEPLOYS_FILE, 'utf8')); } catch { return {}; } };
// A dashboard-started deploy: output is kept in memory while it runs (for the live view) and the last 10 runs per app are persisted with their log tail
const deployRuns = new Map();
const MAX_LIVE_LOG = 500000, HISTORY_LEN = 10, HISTORY_LOG = 20000;
function beginRun(name, trigger) {
  const run = { id: Date.now(), name, trigger, startedAt: Date.now(), log: '' };
  deployRuns.set(name, run);
  return run;
}
const runWrite = (run, t) => { if (run.log.length < MAX_LIVE_LOG) run.log += t; };
function endRun(run, ok, error) {
  deployRuns.delete(run.name);
  const data = loadDeploys();
  const ms = Date.now() - run.startedAt;
  const entry = { id: run.id, at: new Date(run.startedAt).toISOString(), ms, ok, trigger: run.trigger, log: run.log.slice(-HISTORY_LOG) };
  if (error) entry.error = String(error).slice(-600);
  data[run.name] = { ...data[run.name], finished: Math.floor(Date.now() / 1000), ms, ok, history: [entry, ...(data[run.name] || {}).history || []].slice(0, HISTORY_LEN) };
  fs.writeFileSync(DEPLOYS_FILE, JSON.stringify(data, null, 2), { mode: 0o600 });
}

// Remembers where an app was created from, so a failed first deploy can be retried without recreating the app
function saveSource(name, source) {
  const data = loadDeploys();
  data[name] = { ...data[name], source };
  fs.writeFileSync(DEPLOYS_FILE, JSON.stringify(data, null, 2), { mode: 0o600 });
}
const sourceOf = (name) => { const c = loadAuto()[name]; return c ? { repo: c.repo, branch: c.branch, private: !!c.private } : (loadDeploys()[name] || {}).source || null; };

// Unix time each app's git repo was last updated (push or git:sync), i.e. when its last deploy started; cached
let deployCache = { at: 0, promise: null };
app.get('/api/apps/deploys', wrap(async (req, res) => {
  if (Date.now() - deployCache.at > 60000) {
    deployCache = { at: Date.now(), promise: dokku(['git:report']).then((out) => {
      const result = {};
      let current = null;
      for (const l of lines(out)) {
        const m = l.match(/^=====> (\S+) git information/);
        if (m) { current = m[1]; continue; }
        const t = l.match(/^Git last updated at:\s*(\d+)/i);
        if (current && t) result[current] = Number(t[1]);
      }
      return result;
    }) };
    deployCache.promise.catch(() => { deployCache.at = 0; });
  }
  const recorded = loadDeploys(), out = {};
  for (const [n, t] of Object.entries(await deployCache.promise)) out[n] = { started: t };
  for (const [n, r] of Object.entries(recorded)) { const { history, ...rest } = r; out[n] = { ...out[n], ...rest }; }
  res.json(out);
}));

const validApp = (req, res, next) =>
  APP_RE.test(req.params.name) ? next() : res.status(400).json({ error: 'Invalid app name' });

// Live log + history for one app's Manage page. `run`/`since` let the client fetch only new output of the current run.
app.get('/api/apps/:name/deployments', validApp, wrap(async (req, res) => {
  const name = req.params.name, cur = deployRuns.get(name);
  const history = ((loadDeploys()[name] || {}).history || []).map(({ log, ...h }) => h);
  const out = { history, running: !!cur };
  if (cur) {
    const since = Number(req.query.run) === cur.id ? Math.max(0, Number(req.query.since) || 0) : 0;
    Object.assign(out, { run: cur.id, trigger: cur.trigger, startedAt: cur.startedAt, text: cur.log.slice(since), next: cur.log.length });
  }
  res.json(out);
}));

app.get('/api/apps/:name/deployments/:id/log', validApp, wrap(async (req, res) => {
  const h = ((loadDeploys()[req.params.name] || {}).history || []).find((x) => String(x.id) === req.params.id);
  if (!h) return res.status(404).json({ error: 'Deployment not found' });
  res.type('text/plain').send(h.log || '');
}));

// URLs of every app from two dokku calls in total (not one per app), cached, so the Open button needs no round trip.
// Apps without vhosts get no entry; the client then falls back to the per-app lookup.
let urlsCache = { at: 0, promise: null };
const reportSections = (out, kind) => {
  const result = {};
  let cur = null;
  for (const l of lines(out)) {
    const m = l.match(new RegExp(`^=====> (\\S+) ${kind} information`));
    if (m) { cur = result[m[1]] = {}; continue; }
    const i = l.indexOf(':');
    if (cur && i > 0) cur[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim();
  }
  return result;
};
app.get('/api/apps/urls', wrap(async (req, res) => {
  if (Date.now() - urlsCache.at > 30000) {
    urlsCache = { at: Date.now(), promise: (async () => {
      const [dom, certs] = await Promise.all([dokku(['domains:report']), dokku(['certs:report']).catch(() => '')]);
      const ssl = reportSections(certs, 'certs');
      const out = {};
      for (const [n, r] of Object.entries(reportSections(dom, 'domains'))) {
        const hosts = (r['domains app vhosts'] || '').split(/\s+/).filter(Boolean);
        if (hosts.length) out[n] = hosts.map((h) => `${ssl[n] && ssl[n]['ssl enabled'] === 'true' ? 'https' : 'http'}://${h}`);
      }
      return out;
    })() };
    urlsCache.promise.catch(() => { urlsCache.at = 0; });
  }
  res.json(await urlsCache.promise);
}));

app.get('/api/apps/status', wrap(async (req, res) => {
  const reports = await appStatuses();
  const out = {};
  for (const [name, r] of Object.entries(reports)) {
    out[name] = building.has(name) || running.has(name) ? 'deploying'
      : r.Deployed === 'false' ? 'undeployed'
      : r.Running === 'true' ? 'running'
      : r.Running === 'mixed' ? 'partial' : 'stopped';
  }
  res.json(out);
}));

app.post('/api/apps', wrap(async (req, res) => {
  const name = String(req.body.name || '');
  if (!APP_RE.test(name)) return res.status(400).json({ error: 'Invalid app name (lowercase letters, digits, dashes)' });
  await dokku(['apps:create', name]);
  res.status(201).json({ name });
}));

app.delete('/api/apps/:name', wrap(async (req, res) => {
  if (!APP_RE.test(req.params.name)) return res.status(400).json({ error: 'Invalid app name' });
  await dokku(['--force', 'apps:destroy', req.params.name]);
  res.status(204).end();
}));

// --- App details, lifecycle, config ---

// Parses "Key:   value" report lines into an object
const parseReport = (out) => {
  const obj = {};
  for (const l of lines(out)) {
    const i = l.indexOf(':');
    if (i > 0 && !l.startsWith('=====>')) obj[l.slice(0, i).trim()] = l.slice(i + 1).trim();
  }
  return obj;
};

// dokku lists repeated URLs, and both http:// and https:// for the same host; keep one per host, preferring https
function uniqueUrls(list) {
  const byHost = new Map();
  for (const u of list) {
    const key = u.replace(/^https?:\/\//, '').replace(/\/$/, '');
    const prev = byHost.get(key);
    if (!prev || (/^https:/.test(u) && !/^https:/.test(prev))) byHost.set(key, u);
  }
  return [...byHost.values()];
}

app.get('/api/apps/:name/info', validApp, wrap(async (req, res) => {
  const n = req.params.name;
  const [ps, urls] = await Promise.all([dokku(['ps:report', n]), dokku(['urls', n]).catch(() => '')]);
  res.json({ report: parseReport(ps), urls: uniqueUrls(lines(urls)) });
}));

// Rebuild runs in the background and is tracked like a deploy (live log + history on the Overview tab)
app.post('/api/apps/:name/rebuild', validApp, wrap(async (req, res) => {
  const name = req.params.name;
  if (building.has(name) || running.has(name)) return res.status(409).json({ error: 'A deploy or rebuild is already running for this app' });
  building.add(name);
  const run = beginRun(name, 'rebuild');
  res.status(202).json({ ok: true });
  let error;
  try { await dokkuStream(['ps:rebuild', name], (t) => runWrite(run, t)); } catch (e) { error = e.message.slice(-600); }
  building.delete(name);
  endRun(run, !error, error);
}));

app.post('/api/apps/:name/:action(restart|stop|start)', validApp, wrap(async (req, res) => {
  // Restarts of big apps can take minutes
  await dokku([`ps:${req.params.action}`, req.params.name], undefined, { timeout: 15 * 60 * 1000 });
  res.json({ ok: true });
}));

// --- Domains and Let's Encrypt (letsencrypt plugin) ---
app.get('/api/apps/:name/domains', validApp, wrap(async (req, res) => {
  const out = await dokku(['domains:report', req.params.name, '--domains-app-vhosts']);
  res.json(out.split(/\s+/).filter(Boolean));
}));

app.post('/api/apps/:name/domains', validApp, wrap(async (req, res) => {
  const domain = String(req.body.domain || '').trim().toLowerCase();
  if (!DOMAIN_RE.test(domain)) return res.status(400).json({ error: 'Invalid domain name' });
  await dokku(['domains:add', req.params.name, domain]);
  res.status(201).json({ domain });
}));

app.delete('/api/apps/:name/domains/:domain', validApp, wrap(async (req, res) => {
  if (!DOMAIN_RE.test(req.params.domain)) return res.status(400).json({ error: 'Invalid domain name' });
  await dokku(['domains:remove', req.params.name, req.params.domain]);
  res.status(204).end();
}));

// Domains each app's certificate was issued for (letsencrypt:list does not show them), to warn when a domain was added later
const CERTS_FILE = path.join(path.dirname(DATA_FILE), 'certdomains.json');
const loadCerts = () => { try { return JSON.parse(fs.readFileSync(CERTS_FILE, 'utf8')); } catch { return {}; } };
const saveCerts = (d) => fs.writeFileSync(CERTS_FILE, JSON.stringify(d, null, 2), { mode: 0o600 });
const appDomains = async (name) => (await dokku(['domains:report', name, '--domains-app-vhosts'])).split(/\s+/).filter(Boolean);

// Output of the last enable/disable attempt per app, so errors can be read later under the Logs tab
const LELOG_FILE = path.join(path.dirname(DATA_FILE), 'letsencrypt-log.json');
const loadLeLog = () => { try { return JSON.parse(fs.readFileSync(LELOG_FILE, 'utf8')); } catch { return {}; } };
function saveLeLog(name, action, ok, output) {
  const all = loadLeLog();
  all[name] = { at: Date.now(), action, ok, output: String(output || '').slice(-20000) };
  try { fs.writeFileSync(LELOG_FILE, JSON.stringify(all), { mode: 0o600 }); } catch {}
}
app.get('/api/apps/:name/letsencrypt/log', validApp, wrap(async (req, res) => {
  res.json(loadLeLog()[req.params.name] || null);
}));

app.get('/api/apps/:name/letsencrypt', validApp, wrap(async (req, res) => {
  const out = await dokku(['letsencrypt:list']);
  const row = lines(out).map((l) => l.split(/\s{2,}/)).find((c) => c[0] === req.params.name);
  res.json(row ? { enabled: true, expires: row[1] || '', remaining: row[2] || '', autoRenew: row[3] || '', covered: loadCerts()[req.params.name] || null } : { enabled: false });
}));

app.post('/api/apps/:name/letsencrypt/:action(enable|disable)', validApp, wrap(async (req, res) => {
  const name = req.params.name, enable = req.params.action === 'enable';
  // Enabling an app that already has a certificate requests a new one for all of its current domains
  try {
    const out = await dokku([`letsencrypt:${req.params.action}`, name], undefined, { timeout: 5 * 60 * 1000, combine: true });
    saveLeLog(name, req.params.action, true, out);
  } catch (e) {
    saveLeLog(name, req.params.action, false, e.message);
    throw e;
  }
  const certs = loadCerts();
  if (enable) certs[name] = await appDomains(name).catch(() => null) || undefined; else delete certs[name];
  saveCerts(certs);
  res.json({ ok: true });
}));

app.put('/api/letsencrypt/email', wrap(async (req, res) => {
  const email = String(req.body.email || '').trim();
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Invalid email address' });
  await dokku(['letsencrypt:set', '--global', 'email', email]);
  res.json({ ok: true });
}));

app.post('/api/letsencrypt/auto-renew', wrap(async (req, res) => {
  await dokku(['letsencrypt:cron-job', '--add']);
  res.json({ ok: true });
}));

app.get('/api/apps/:name/logs', validApp, wrap(async (req, res) => {
  const num = Math.min(Math.max(parseInt(req.query.num, 10) || 100, 1), 1000);
  res.type('text/plain').send(await dokku(['logs', req.params.name, '--num', String(num)]));
}));

// Changing config makes Dokku restart/rebuild the app inside the same command, which can exceed the ssh timeout
// (or fail when the app's current deploy is broken). Apply with --no-restart, then restart separately with a long timeout.
async function applyConfig(app, [cmd, ...rest], restart) {
  await dokku([cmd, '--no-restart', app, ...rest]);
  if (restart) {
    try { await dokku(['ps:restart', app], undefined, { timeout: 10 * 60 * 1000 }); }
    catch (e) { throw new Error(`Saved, but the restart failed: ${e.message}`); }
  }
}

// Address other apps on a shared docker network can use: <app>.web:<container port>
app.get('/api/apps/:name/internal', validApp, wrap(async (req, res) => {
  const n = req.params.name;
  const [ports, port, nets] = await Promise.all([
    dokku(['ports:report', n, '--ports-map']).catch(() => ''),
    dokku(['config:get', n, 'PORT']).catch(() => ''),
    dokku(['network:report', n, '--network-attach-post-create']).catch(() => ''),
  ]);
  const mapped = [...new Set(ports.split(/\s+/).map((m) => m.split(':')[2]).filter((p) => /^\d+$/.test(p || '')))];
  const list = mapped.length ? mapped : [/^\d+$/.test(port.trim()) ? port.trim() : '5000'];
  res.json({ host: `${n}.web`, container: `${n}.web.1`, ports: list, networks: nets.split(/[\s,]+/).filter(Boolean) });
}));

app.get('/api/apps/:name/config', validApp, wrap(async (req, res) => {
  res.json(parseReport(await dokku(['config:show', req.params.name])));
}));

app.put('/api/apps/:name/config', validApp, wrap(async (req, res) => {
  const { key, value } = req.body;
  if (!ENV_RE.test(String(key))) return res.status(400).json({ error: 'Invalid variable name' });
  await applyConfig(req.params.name, ['config:set', `${key}=${String(value ?? '')}`], req.body.restart !== false);
  res.json({ ok: true });
}));

// --- Memory limit per app (resource plugin, built into Dokku) ---
const MEM_RE = /^\d{1,6}[kmgKMG]?[bB]?$/;
const memOf = (rep) => {
  const k = Object.keys(rep).find((x) => /limit/i.test(x) && /memory/i.test(x) && !/swap/i.test(x));
  const v = k ? rep[k].trim() : '';
  return /^(0|none|unlimited)?$/i.test(v) ? '' : v;
};

app.get('/api/apps/:name/memory', validApp, wrap(async (req, res) => {
  res.json({ limit: memOf(parseReport(await dokku(['resource:report', req.params.name]))) });
}));

app.put('/api/apps/:name/memory', validApp, wrap(async (req, res) => {
  const n = req.params.name, limit = String(req.body.limit || '').trim();
  if (!limit) await dokku(['resource:limit-clear', n]);
  else {
    if (!MEM_RE.test(limit)) return res.status(400).json({ error: 'Use a number with an optional unit, e.g. 512m or 1g' });
    await dokku(['resource:limit', '--memory', limit, n]);
  }
  if (req.body.restart) await dokku(['ps:restart', n], undefined, { timeout: 5 * 60 * 1000 });
  res.json({ ok: true });
}));

// --- Deploy speed: zero-downtime check timings and skipping ---
const CHECK_VARS = { wait: 'DOKKU_CHECKS_WAIT', timeout: 'DOKKU_CHECKS_TIMEOUT', attempts: 'DOKKU_CHECKS_ATTEMPTS' };

app.get('/api/apps/:name/speed', validApp, wrap(async (req, res) => {
  const n = req.params.name;
  const [cfg, rep] = await Promise.all([dokku(['config:show', n]), dokku(['checks:report', n]).catch(() => '')]);
  const c = parseReport(cfg);
  const r = parseReport(rep), dk = Object.keys(r).find((x) => /disabled/i.test(x));
  const disabled = (dk ? r[dk] : 'none').trim();
  const out = { skip: disabled !== 'none' && disabled !== '' };
  for (const [k, v] of Object.entries(CHECK_VARS)) out[k] = c[v] || '';
  res.json(out);
}));

app.put('/api/apps/:name/speed', validApp, wrap(async (req, res) => {
  const n = req.params.name;
  const pairs = []; const unset = [];
  for (const [k, v] of Object.entries(CHECK_VARS)) {
    const val = String(req.body[k] ?? '').trim();
    if (!val) { unset.push(v); continue; }
    if (!/^\d{1,4}$/.test(val) || (k !== 'attempts' && Number(val) < 1)) return res.status(400).json({ error: `${k} must be a whole number of at least 1` });
    pairs.push(`${v}=${val}`);
  }
  if (pairs.length) await dokku(['config:set', '--no-restart', n, ...pairs]);
  if (unset.length) await dokku(['config:unset', '--no-restart', n, ...unset]);
  await dokku([req.body.skip ? 'checks:disable' : 'checks:enable', n]);
  res.json({ ok: true });
}));

app.post('/api/apps/:name/config/bulk', validApp, wrap(async (req, res) => {
  const vars = req.body.vars;
  if (!vars || typeof vars !== 'object' || Array.isArray(vars)) return res.status(400).json({ error: 'Expected an object of variables' });
  const entries = Object.entries(vars);
  if (!entries.length) return res.status(400).json({ error: 'No variables provided' });
  const bad = entries.find(([k]) => !ENV_RE.test(k));
  if (bad) return res.status(400).json({ error: `Invalid variable name: ${bad[0]}` });
  const pairs = entries.map(([k, v]) => `${k}=${typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v ?? '')}`);
  await applyConfig(req.params.name, ['config:set', ...pairs], req.body.restart !== false);
  res.json({ ok: true, count: pairs.length });
}));

app.delete('/api/apps/:name/config/:key', validApp, wrap(async (req, res) => {
  if (!ENV_RE.test(req.params.key)) return res.status(400).json({ error: 'Invalid variable name' });
  await applyConfig(req.params.name, ['config:unset', req.params.key], req.query.restart !== '0');
  res.status(204).end();
}));

// --- Server status (host running the dashboard) ---
const cpuTimes = () => os.cpus().reduce((t, c) => { for (const k in c.times) t.total += c.times[k]; t.idle += c.times.idle; return t; }, { idle: 0, total: 0 });
let lastCpu = cpuTimes();
function cpuPercent() {
  const now = cpuTimes(), dt = now.total - lastCpu.total, di = now.idle - lastCpu.idle;
  lastCpu = now;
  return dt > 0 ? Math.round((1 - di / dt) * 1000) / 10 : 0;
}
const run = (cmd, args) => new Promise((resolve) => execFile(cmd, args, { timeout: 10000 }, (e, out) => resolve(e ? '' : out)));

// Dokku commands are heavy (each loads its plugin scripts), so rarely-changing values are cached
let versionCache = { at: 0, value: '' };
async function dokkuVersion() {
  if (!versionCache.value || Date.now() - versionCache.at > 10 * 60 * 1000) versionCache = { at: Date.now(), value: await dokku(['version']).catch(() => '') };
  return versionCache.value;
}

// Rarely-changing host details, cached for 10 minutes
let infoCache = { at: 0, value: null };
async function serverInfo() {
  if (infoCache.value && Date.now() - infoCache.at < 10 * 60 * 1000) return infoCache.value;
  const [dfOut, memOut, osRel, dockerV, dokkuPlugins, appsOut] = await Promise.all([
    run('df', ['-kP', '-x', 'tmpfs', '-x', 'devtmpfs', '-x', 'overlay', '-x', 'squashfs']),
    fs.promises.readFile('/proc/meminfo', 'utf8').catch(() => ''),
    fs.promises.readFile('/etc/os-release', 'utf8').catch(() => ''),
    run('docker', ['version', '--format', '{{.Server.Version}}']),
    dokku(['plugin:list']).catch(() => ''),
    dokku(['apps:list']).catch(() => ''),
  ]);
  const kv = (t) => Object.fromEntries(t.split('\n').map((l) => l.match(/^([A-Za-z_]+)[=:]\s*"?(.*?)"?$/)).filter(Boolean).map((m) => [m[1], m[2]]));
  const mem = kv(memOut), rel = kv(osRel);
  const kb = (k) => (mem[k] ? parseInt(mem[k], 10) * 1024 : 0);
  const cpus = os.cpus();
  const disks = dfOut.trim().split('\n').slice(1).map((l) => l.split(/\s+/)).filter((d, i, all) => d.length >= 6 && d[5].startsWith('/') && !d[5].startsWith('/etc/') && all.findIndex((x) => x[0] === d[0]) === i)
    .map((d) => ({ device: d[0], mount: d[5], total: Number(d[1]) * 1024, used: Number(d[2]) * 1024 }));
  const network = Object.entries(os.networkInterfaces()).flatMap(([name, list]) => list.filter((i) => !i.internal && !i.address.startsWith('fe80:')).map((i) => ({ name, address: i.address, family: i.family })));
  const plugins = lines(dokkuPlugins).map((l) => l.split(/\s+/)).filter((p) => /^[a-z0-9-]+$/.test(p[0]) && /^\d/.test(p[1] || '')).map((p) => `${p[0]} ${p[1]}`);
  infoCache = { at: Date.now(), value: {
    hostname: os.hostname(), os: rel.PRETTY_NAME || `${os.type()} ${os.release()}`, kernel: os.release(), arch: os.arch(),
    cpuModel: cpus[0] ? cpus[0].model.trim() : '', cores: cpus.length, memoryTotal: kb('MemTotal') || os.totalmem(),
    swap: { total: kb('SwapTotal'), used: kb('SwapTotal') - kb('SwapFree') }, disks, network,
    docker: dockerV.trim(), dokku: (await dokkuVersion()).trim().replace(/^dokku version\s*/i, ''), plugins,
    appCount: lines(appsOut).filter((l) => !l.startsWith('=====>')).length, nodeVersion: process.version,
  } };
  return infoCache.value;
}
app.get('/api/server/info', wrap(async (req, res) => res.json(await serverInfo())));

app.get('/api/server/status', wrap(async (req, res) => {
  const [dfOut, version] = await Promise.all([run('df', ['-kP', '/']), dokkuVersion()]);
  const d = dfOut.trim().split('\n')[1]?.split(/\s+/);
  const disk = d ? { total: Number(d[1]) * 1024, used: Number(d[2]) * 1024 } : null;
  const total = os.totalmem(), free = os.freemem();
  res.json({
    hostname: os.hostname(), uptime: os.uptime(), cores: os.cpus().length, load: os.loadavg(),
    cpu: cpuPercent(), memory: { total, used: total - free }, disk, dokku: version.trim().replace(/^dokku version\s*/i, ''),
  });
}));

// --- Benchmark: runs on the dashboard host, one run at a time; last 10 results are kept ---
const BENCH_FILE = path.join(path.dirname(DATA_FILE), 'benchmarks.json');
const loadBench = () => { try { return JSON.parse(fs.readFileSync(BENCH_FILE, 'utf8')); } catch { return []; } };
let benchRun = null;
// test where the apps live (real disk), not /tmp which may be RAM-backed
const benchDir = () => { for (const d of ['/var/lib/dokku', path.dirname(DATA_FILE)]) { try { fs.accessSync(d, fs.constants.W_OK); return d; } catch {} } return os.tmpdir(); };

app.get('/api/benchmark', wrap(async (req, res) => {
  res.json({ running: benchRun ? { step: benchRun.step, startedAt: benchRun.startedAt } : null, error: benchRun ? null : lastBenchError, history: loadBench() });
}));

let lastBenchError = null;
app.post('/api/benchmark', wrap(async (req, res) => {
  if (benchRun) return res.status(409).json({ error: 'A benchmark is already running' });
  benchRun = { step: 'Starting', startedAt: Date.now() }; lastBenchError = null;
  require('./benchmark').runAll(benchDir(), (step) => { benchRun.step = step; })
    .then((r) => fs.writeFileSync(BENCH_FILE, JSON.stringify([r, ...loadBench()].slice(0, 10))))
    .catch((e) => { lastBenchError = e.message; })
    .finally(() => { benchRun = null; });
  res.status(202).json({ ok: true });
}));

// --- PostgreSQL (dokku-postgres plugin) ---
const validSvc = (req, res, next) =>
  SVC_RE.test(req.params.svc) ? next() : res.status(400).json({ error: 'Invalid service name' });

app.get('/api/postgres', wrap(async (req, res) => {
  const names = lines(await dokku(['postgres:list'])).filter((l) => !l.startsWith('=====>') && SVC_RE.test(l));
  // one postgres:info per service gives status, version, exposed ports and links together
  const services = await Promise.all(names.map(async (name) => {
    const info = parseReport(await dokku(['postgres:info', name]).catch(() => ''));
    const links = (info.Links || '').split(/[\s,]+/).filter((l) => APP_RE.test(l));
    return { name, apps: links, status: info.Status || 'unknown', version: info.Version || '', exposed: /\d/.test(info['Exposed ports'] || '') ? info['Exposed ports'] : '' };
  }));
  res.json(services);
}));

app.post('/api/postgres', wrap(async (req, res) => {
  const name = String(req.body.name || '');
  if (!SVC_RE.test(name)) return res.status(400).json({ error: 'Invalid service name' });
  await dokku(['postgres:create', name]);
  res.status(201).json({ name });
}));

app.get('/api/postgres/:svc', validSvc, wrap(async (req, res) => {
  res.json(parseReport(await dokku(['postgres:info', req.params.svc])));
}));

// shared_buffers is a server option that dokku-postgres stores as container config options; changing it recreates the container (data is kept)
const PG_OPT_RE = /(?:^|\s)-c\s+shared_buffers=\S+/g;
const pgOptions = (info) => { const k = Object.keys(info).find((x) => /config options/i.test(x)); return k ? info[k].trim() : ''; };
const sharedBuffersOf = (opts) => { const m = /-c\s+shared_buffers=(\S+)/.exec(opts); return m ? m[1] : ''; };

app.get('/api/postgres/:svc/tuning', validSvc, wrap(async (req, res) => {
  const opts = pgOptions(parseReport(await dokku(['postgres:info', req.params.svc])));
  res.json({ options: opts, sharedBuffers: sharedBuffersOf(opts), hostMemory: os.totalmem() });
}));

app.put('/api/postgres/:svc/tuning', validSvc, wrap(async (req, res) => {
  const n = req.params.svc, v = String(req.body.sharedBuffers || '').trim();
  if (v && !/^\d{1,7}\s?(kB|MB|GB|TB)$/i.test(v)) return res.status(400).json({ error: 'Use a number with a unit, e.g. 256MB or 1GB' });
  const value = v.replace(/\s/g, '').replace(/(kb|mb|gb|tb)$/i, (u) => (u.toLowerCase() === 'kb' ? 'kB' : u.toUpperCase()));
  const rest = pgOptions(parseReport(await dokku(['postgres:info', n]))).replace(PG_OPT_RE, '').trim();
  const next = [rest, value && `-c shared_buffers=${value}`].filter(Boolean).join(' ');
  await dokku(['postgres:upgrade', '--config-options', next, n], undefined, { timeout: 10 * 60 * 1000 });
  res.json({ ok: true, options: next });
}));

app.delete('/api/postgres/:svc', validSvc, wrap(async (req, res) => {
  await dokku(['postgres:destroy', req.params.svc, '--force']);
  res.status(204).end();
}));

app.post('/api/postgres/:svc/:action(restart|expose|unexpose)', validSvc, wrap(async (req, res) => {
  const { action, svc } = req.params;
  const args = [`postgres:${action}`, svc];
  if (action === 'expose' && req.body.port) {
    const port = String(req.body.port);
    if (!/^\d{1,5}$/.test(port) || +port < 1 || +port > 65535) return res.status(400).json({ error: 'Invalid port' });
    args.push(port);
  }
  await dokku(args);
  res.json({ ok: true });
}));

app.get('/api/postgres/:svc/logs', validSvc, wrap(async (req, res) => {
  const num = Math.min(Math.max(parseInt(req.query.num, 10) || 100, 1), 1000);
  res.type('text/plain').send(await dokku(['postgres:logs', req.params.svc, '--num', String(num)]));
}));

// Streams a dump through SSH so large databases are never buffered in memory
app.get('/api/postgres/:svc/export', validSvc, (req, res) => {
  const p = spawn('ssh', sshArgsFor(['postgres:export', req.params.svc]));
  let err = '';
  p.stderr.on('data', (d) => { err += d; });
  p.on('error', (e) => res.headersSent ? res.destroy() : res.status(500).json({ error: e.message }));
  p.stdout.once('data', (first) => {
    res.set({ 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="${req.params.svc}.dump"` });
    res.write(first);
    p.stdout.pipe(res);
  });
  p.on('close', (code) => {
    if (res.headersSent) return res.end();
    res.status(code === 0 ? 200 : 500).json(code === 0 ? { ok: true } : { error: err.trim() || 'Export failed' });
  });
  res.on('close', () => p.kill());
});

// Replaces the database contents with the uploaded dump
app.post('/api/postgres/:svc/import', validSvc, express.raw({ type: '*/*', limit: '500mb' }), wrap(async (req, res) => {
  if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'Empty dump' });
  await new Promise((resolve, reject) => {
    const p = spawn('ssh', sshArgsFor(['postgres:import', req.params.svc]));
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(err.trim() || 'Import failed'))));
    p.stdin.on('error', () => {});
    p.stdin.end(req.body);
  });
  res.json({ ok: true });
}));

// Dokku's Postgres uses a self-signed certificate. "no-verify" is only understood by node-postgres; libpq clients
// (Python/psycopg2, Rails, Go, ...) reject it and need "require". "none" leaves DATABASE_URL untouched.
const SSLMODES = ['require', 'no-verify', 'disable', 'none'];
const DEFAULT_SSLMODE = SSLMODES.includes(process.env.DATABASE_SSLMODE) ? process.env.DATABASE_SSLMODE : 'require';
// Node's pg treats require as verify-full, which fails against Dokku Postgres' self-signed cert; libpq clients need require
const EXPLICIT_SSLMODE = SSLMODES.includes(process.env.DATABASE_SSLMODE);
async function sslmodeForRepo(repo, branch) {
  if (EXPLICIT_SSLMODE) return DEFAULT_SSLMODE;
  try { await gh(`/repos/${repo}/contents/package.json?ref=${encodeURIComponent(branch)}`); return 'no-verify'; } catch { return 'require'; }
}
// dokku links add a <VAR>_<COLOR> alias when the app already has <VAR>; clear it first so the link overwrites it,
// and put it back if the link fails
async function linkService(plugin, envVar, svc, appName) {
  const old = (await dokku(['config:get', appName, envVar]).catch(() => '')).trim();
  if (old) await dokku(['config:unset', '--no-restart', appName, envVar]);
  try {
    await dokku([`${plugin}:link`, svc, appName]);
  } catch (e) {
    if (old) await dokku(['config:set', '--no-restart', appName, `${envVar}=${old}`]).catch(() => {});
    throw e;
  }
}

async function linkPostgres(svc, appName, sslmode = DEFAULT_SSLMODE) {
  await linkService('postgres', 'DATABASE_URL', svc, appName);
  const url = (await dokku(['config:get', appName, 'DATABASE_URL'])).trim();
  if (url && sslmode !== 'none') {
    const clean = url.replace(/([?&])sslmode=[^&]*(&|$)/, (m, p, tail) => (tail ? p : '')).replace(/[?&]$/, '');
    await dokku(['config:set', appName, `DATABASE_URL=${clean}${clean.includes('?') ? '&' : '?'}sslmode=${sslmode}`]);
  }
}

// Apps that read separate DB_HOST/DB_USER/... variables instead of DATABASE_URL: fill the ones the app declared from the linked DSN
const DB_PART_KEYS = {
  host: ['DB_HOST', 'DATABASE_HOST', 'POSTGRES_HOST', 'PGHOST'],
  port: ['DB_PORT', 'DATABASE_PORT', 'POSTGRES_PORT', 'PGPORT'],
  user: ['DB_USER', 'DB_USERNAME', 'DATABASE_USER', 'POSTGRES_USER', 'PGUSER'],
  password: ['DB_PASSWORD', 'DB_PASS', 'DATABASE_PASSWORD', 'POSTGRES_PASSWORD', 'PGPASSWORD'],
  database: ['DB_NAME', 'DB_DATABASE', 'DATABASE_NAME', 'POSTGRES_DB', 'PGDATABASE'],
};
async function dbPartsConfig(appName, declared) {
  const url = (await dokku(['config:get', appName, 'DATABASE_URL'])).trim();
  let u;
  try { u = new URL(url); } catch { return []; }
  const vals = { host: u.hostname, port: u.port || '5432', user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), database: u.pathname.replace(/^\//, '') };
  const pairs = [];
  for (const [part, keys] of Object.entries(DB_PART_KEYS)) for (const k of keys) if (declared.includes(k)) pairs.push(`${k}=${vals[part]}`);
  return pairs;
}

app.post('/api/postgres/:svc/link', validSvc, wrap(async (req, res) => {
  const appName = String(req.body.app || '');
  if (!APP_RE.test(appName)) return res.status(400).json({ error: 'Invalid app name' });
  const sslmode = req.body.sslmode === undefined ? DEFAULT_SSLMODE : req.body.sslmode;
  if (!SSLMODES.includes(sslmode)) return res.status(400).json({ error: 'Invalid sslmode' });
  await linkPostgres(req.params.svc, appName, sslmode);
  res.json({ ok: true });
}));

app.post('/api/postgres/:svc/unlink', validSvc, wrap(async (req, res) => {
  const appName = String(req.body.app || '');
  if (!APP_RE.test(appName)) return res.status(400).json({ error: 'Invalid app name' });
  await dokku(['postgres:unlink', req.params.svc, appName]);
  res.json({ ok: true });
}));

// --- Docker networks: create them and attach apps (network:set <app> attach-post-create) ---
const BUILTIN_NETWORKS = ['bridge', 'host', 'none'];
const appNetworks = async (appName) =>
  (await dokku(['network:report', appName, '--network-attach-post-create']).catch(() => '')).split(/[\s,]+/).filter(Boolean);
const validNet = (req, res, next) =>
  SVC_RE.test(req.params.net) ? next() : res.status(400).json({ error: 'Invalid network name' });

app.get('/api/networks', wrap(async (req, res) => {
  const [nets, apps] = await Promise.all([
    dokku(['network:list']),
    dokku(['apps:list']).then((o) => lines(o).filter((l) => !l.startsWith('=====>') && APP_RE.test(l))),
  ]);
  const attached = Object.fromEntries(await Promise.all(apps.map(async (a) => [a, await appNetworks(a)])));
  res.json(lines(nets).filter((l) => !l.startsWith('=====>') && SVC_RE.test(l)).map((name) => ({
    name, builtin: BUILTIN_NETWORKS.includes(name), apps: apps.filter((a) => attached[a].includes(name)),
  })));
}));

app.post('/api/networks', wrap(async (req, res) => {
  const name = String(req.body.name || '');
  if (!SVC_RE.test(name)) return res.status(400).json({ error: 'Invalid network name' });
  await dokku(['network:create', name]);
  res.status(201).json({ name });
}));

app.delete('/api/networks/:net', validNet, wrap(async (req, res) => {
  if (BUILTIN_NETWORKS.includes(req.params.net)) return res.status(400).json({ error: 'Built-in networks cannot be deleted' });
  await dokku(['network:destroy', req.params.net, '--force']);
  res.status(204).end();
}));

// Attaching only takes effect when the app's containers are recreated, so the app can be restarted right away
app.post('/api/networks/:net/:action(attach|detach)', validNet, wrap(async (req, res) => {
  const appName = String(req.body.app || '');
  if (!APP_RE.test(appName)) return res.status(400).json({ error: 'Invalid app name' });
  const net = req.params.net, current = await appNetworks(appName);
  const next = req.params.action === 'attach' ? [...new Set([...current, net])] : current.filter((n) => n !== net);
  await dokku(['network:set', appName, 'attach-post-create', ...(next.length ? [next.join(' ')] : [])]);
  if (req.body.restart) await dokku(['ps:restart', appName], undefined, { timeout: 15 * 60 * 1000 });
  res.json({ ok: true, restarted: !!req.body.restart });
}));

// --- Redis (dokku-redis plugin): same shape as PostgreSQL; linking an app sets REDIS_URL ---
app.get('/api/redis', wrap(async (req, res) => {
  const names = lines(await dokku(['redis:list'])).filter((l) => !l.startsWith('=====>') && SVC_RE.test(l));
  res.json(await Promise.all(names.map(async (name) => {
    const info = parseReport(await dokku(['redis:info', name]).catch(() => ''));
    const links = (info.Links || '').split(/[\s,]+/).filter((l) => APP_RE.test(l));
    return { name, apps: links, status: info.Status || 'unknown', version: info.Version || '', exposed: /\d/.test(info['Exposed ports'] || '') ? info['Exposed ports'] : '' };
  })));
}));

app.post('/api/redis', wrap(async (req, res) => {
  const name = String(req.body.name || '');
  if (!SVC_RE.test(name)) return res.status(400).json({ error: 'Invalid service name' });
  await dokku(['redis:create', name], undefined, { timeout: 5 * 60 * 1000 });
  res.status(201).json({ name });
}));

app.get('/api/redis/:svc', validSvc, wrap(async (req, res) => {
  res.json(parseReport(await dokku(['redis:info', req.params.svc])));
}));

app.delete('/api/redis/:svc', validSvc, wrap(async (req, res) => {
  await dokku(['redis:destroy', req.params.svc, '--force']);
  res.status(204).end();
}));

app.post('/api/redis/:svc/:action(restart|expose|unexpose)', validSvc, wrap(async (req, res) => {
  const { action, svc } = req.params;
  const args = [`redis:${action}`, svc];
  if (action === 'expose' && req.body.port) {
    const port = String(req.body.port);
    if (!/^\d{1,5}$/.test(port) || +port < 1 || +port > 65535) return res.status(400).json({ error: 'Invalid port' });
    args.push(port);
  }
  await dokku(args);
  res.json({ ok: true });
}));

app.get('/api/redis/:svc/logs', validSvc, wrap(async (req, res) => {
  const num = Math.min(Math.max(parseInt(req.query.num, 10) || 100, 1), 1000);
  res.type('text/plain').send(await dokku(['redis:logs', req.params.svc, '--num', String(num)]));
}));

app.post('/api/redis/:svc/:action(link|unlink)', validSvc, wrap(async (req, res) => {
  const appName = String(req.body.app || '');
  if (!APP_RE.test(appName)) return res.status(400).json({ error: 'Invalid app name' });
  if (req.params.action === 'link') {
    await linkService('redis', 'REDIS_URL', req.params.svc, appName);
    return res.json({ ok: true });
  }
  await dokku([`redis:${req.params.action}`, req.params.svc, appName]);
  res.json({ ok: true });
}));

app.get('/api/keys', wrap(async (req, res) => {
  const out = await dokku(['ssh-keys:list']);
  res.json(lines(out).map((l) => {
    const m = l.match(/NAME="([^"]*)"\s+SSHCOMMAND="[^"]*"\s+FINGERPRINT="?([^"\s]*)/) || [];
    return { name: m[1] || l, fingerprint: m[2] || '' };
  }));
}));

app.post('/api/keys', wrap(async (req, res) => {
  const name = String(req.body.name || '');
  const key = String(req.body.key || '').trim();
  if (!KEY_NAME_RE.test(name)) return res.status(400).json({ error: 'Invalid key name' });
  if (!PUBKEY_RE.test(key)) return res.status(400).json({ error: 'Invalid public key' });
  await dokku(['ssh-keys:add', name], key + '\n');
  res.status(201).json({ name });
}));

app.delete('/api/keys/:name', wrap(async (req, res) => {
  if (!KEY_NAME_RE.test(req.params.name)) return res.status(400).json({ error: 'Invalid key name' });
  await dokku(['ssh-keys:remove', req.params.name]);
  res.status(204).end();
}));

// --- GitHub repositories -> Dokku apps ---
const GH_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const BRANCH_RE = /^[A-Za-z0-9_][A-Za-z0-9._\/-]{0,99}$/;

async function gh(path, { method = 'GET', body } = {}) {
  const r = await fetch(`${process.env.GITHUB_API || "https://api.github.com"}${path}`, {
    method,
    headers: { Authorization: `Bearer ${GITHUB_TOKEN}`, Accept: 'application/vnd.github+json', 'User-Agent': 'dokku-dashboard', 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`GitHub API error ${r.status}`);
  return r.status === 204 ? null : r.json();
}

// Creates (or updates) the push webhook on the repo. Never throws: the result is shown in the UI.
const hookUrl = () => `${PUBLIC_URL.replace(/\/+$/, '')}/api/webhooks/github`;
async function ensureWebhook(repo) {
  if (!GITHUB_TOKEN || !PUBLIC_URL || !GITHUB_WEBHOOK_SECRET) return { ok: false, message: 'Not automatic: set GITHUB_TOKEN, GITHUB_WEBHOOK_SECRET and PUBLIC_URL to create webhooks automatically' };
  try {
    const config = { url: hookUrl(), content_type: 'json', secret: GITHUB_WEBHOOK_SECRET };
    const existing = (await gh(`/repos/${repo}/hooks?per_page=100`)).find((h) => h.config && h.config.url === config.url);
    if (existing) {
      await gh(`/repos/${repo}/hooks/${existing.id}`, { method: 'PATCH', body: { config, events: ['push'], active: true } });
      return { ok: true, message: 'Webhook already present (updated)' };
    }
    await gh(`/repos/${repo}/hooks`, { method: 'POST', body: { name: 'web', config, events: ['push'], active: true } });
    return { ok: true, message: 'Webhook created' };
  } catch (e) {
    return { ok: false, message: `Could not create the webhook (${e.message}). The token needs admin:repo_hook (classic) or Webhooks read/write (fine-grained) and admin access to the repo` };
  }
}

async function removeWebhook(repo) {
  if (!GITHUB_TOKEN || !PUBLIC_URL) return;
  try {
    const hook = (await gh(`/repos/${repo}/hooks?per_page=100`)).find((h) => h.config && h.config.url === hookUrl());
    if (hook) await gh(`/repos/${repo}/hooks/${hook.id}`, { method: 'DELETE' });
  } catch { /* best effort */ }
}

app.get('/api/github/repos', wrap(async (req, res) => {
  if (!GITHUB_TOKEN) return res.json({ configured: false, repos: [] });
  const repos = [];
  for (let page = 1; page <= 5; page++) {
    const batch = await gh(`/user/repos?per_page=100&sort=pushed&page=${page}`);
    repos.push(...batch.map((r) => ({ full_name: r.full_name, private: r.private, default_branch: r.default_branch, description: r.description || '' })));
    if (batch.length < 100) break;
  }
  res.json({ configured: true, repos });
}));

const ENV_EXAMPLE_FILES = ['.env.example', '.env.sample', '.env.template', 'example.env', '.env.dist'];
// Looks for an example env file in the repo so the create form can prefill the variables
app.get('/api/github/env-example', wrap(async (req, res) => {
  const repo = String(req.query.repo || ''), branch = String(req.query.branch || '');
  if (!GITHUB_TOKEN) return res.json({ file: null, text: '' });
  if (!GH_REPO_RE.test(repo) || (branch && !BRANCH_RE.test(branch))) return res.status(400).json({ error: 'Invalid repository or branch' });
  for (const file of ENV_EXAMPLE_FILES) {
    const r = await fetch(`${process.env.GITHUB_API || 'https://api.github.com'}/repos/${repo}/contents/${file}${branch ? `?ref=${encodeURIComponent(branch)}` : ''}`, {
      headers: { Authorization: `Bearer ${GITHUB_TOKEN}`, Accept: 'application/vnd.github.raw+json', 'User-Agent': 'dokku-dashboard' },
    });
    if (r.ok) return res.json({ file, text: (await r.text()).slice(0, 50000) });
  }
  res.json({ file: null, text: '' });
}));

app.post('/api/apps/from-github', wrap(async (req, res) => {
  if (!GITHUB_TOKEN) return res.status(400).json({ error: 'GITHUB_TOKEN is not configured on the server' });
  const name = String(req.body.name || '');
  const repo = String(req.body.repo || '');
  const branch = String(req.body.branch || '');
  if (!APP_RE.test(name)) return res.status(400).json({ error: 'Invalid app name (lowercase letters, digits, dashes)' });
  if (!GH_REPO_RE.test(repo)) return res.status(400).json({ error: 'Invalid repository' });
  if (!BRANCH_RE.test(branch)) return res.status(400).json({ error: 'Invalid branch name' });

  const dbChoice = String(req.body.database || '');
  const dbName = dbChoice === 'new' ? `${name}-db`.slice(0, 63) : dbChoice;
  const domain = String(req.body.domain || '').trim().toLowerCase();
  if (domain && !DOMAIN_RE.test(domain)) return res.status(400).json({ error: 'Invalid domain' });
  if (dbChoice && !SVC_RE.test(dbName)) return res.status(400).json({ error: 'Invalid database name' });

  const env = req.body.env && typeof req.body.env === 'object' && !Array.isArray(req.body.env) ? req.body.env : {};
  // postgres:link refuses to run when DATABASE_URL already exists, so a chosen database always wins over the form value
  if (dbChoice) delete env.DATABASE_URL;
  const envPairs = Object.entries(env).map(([k, v]) => `${k}=${String(v ?? '')}`);
  if (Object.keys(env).some((k) => !ENV_RE.test(k))) return res.status(400).json({ error: 'Invalid environment variable name' });

  // Confirms the token can see the repo and tells us whether it needs credentials
  const info = await gh(`/repos/${repo}`);

  // Streams the build output as plain text; the last line is ::RESULT:: followed by JSON
  res.set({ 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  const write = (t) => { if (!res.writableEnded && !res.destroyed) res.write(t); };
  const step = (t) => write(`\n-----> ${t}\n`);
  let created = false;
  try {
    step(`Creating app ${name}`);
    await dokku(['apps:create', name]);
    created = true;
    saveSource(name, { repo: info.full_name, branch, private: !!info.private });
    if (envPairs.length) { step(`Setting ${envPairs.length} environment variable(s)`); await dokku(['config:set', '--no-restart', name, ...envPairs]); }
    if (domain) { step(`Setting domain ${domain}`); await dokku(['domains:set', name, domain]); }
    if (dbChoice) {
      const existing = lines(await dokku(['postgres:list']).catch(() => '')).includes(dbName);
      if (dbChoice === 'new' && existing) throw new Error(`Database "${dbName}" already exists`);
      if (!existing) { step(`Creating Postgres database ${dbName}`); await dokku(['postgres:create', dbName], '', { timeout: 5 * 60 * 1000 }); }
      const sslmode = await sslmodeForRepo(info.full_name, branch);
      step(`Linking ${dbName} to ${name} (sets DATABASE_URL, sslmode=${sslmode})`);
      await linkPostgres(dbName, name, sslmode);
      const split = await dbPartsConfig(name, Object.keys(env));
      if (split.length) { step(`Filling ${split.length} database variable(s) from the link`); await dokku(['config:set', '--no-restart', name, ...split]); }
    }
    if (info.private) await dokku(['git:auth', 'github.com', info.owner.login, GITHUB_TOKEN]);
    step(`Deploying ${info.full_name}@${branch}`);
    building.add(name);
    const run = beginRun(name, 'create');
    const both = (t) => { runWrite(run, t); write(t); };
    try { await dokkuStream(['git:sync', '--build', name, `https://github.com/${info.full_name}.git`, branch], both); }
    catch (e) { endRun(run, false, e.message); throw e; }
    endRun(run, true);
    if (req.body.autoDeploy) {
      const data = loadAuto();
      data[name] = { repo: info.full_name, branch, private: !!info.private, last: { at: new Date().toISOString(), ok: true }, webhook: await ensureWebhook(info.full_name) };
      saveAuto(data);
    }
    building.delete(name);
    write(`\n::RESULT::${JSON.stringify({ ok: true, name })}\n`);
  } catch (e) {
    building.delete(name);
    const error = created ? `App "${name}" was created but a step failed: ${e.message.slice(-600)}` : e.message;
    write(`\n::RESULT::${JSON.stringify({ ok: false, name, error, created })}\n`);
  }
  res.end();
}));

// --- Auto deploy on push ---
const loadAuto = () => { try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch { return {}; } };
const saveAuto = (data) => fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2), { mode: 0o600 });
const running = new Set();
const rerun = new Set();

async function runPredeploy(name, write) {
  const pre = (loadBuild()[name] || {}).predeploy;
  if (!pre || !validCommand(pre)) return;
  write(`\n-----> Pre-deploy command: ${pre}\n`);
  await dokkuStream(['run', name, ...pre.split(' ')], write, 10 * 60 * 1000);
}

async function deployApp(name, trigger = 'push') {
  const cfg = loadAuto()[name];
  if (!cfg) return;
  const result = { at: new Date().toISOString() };
  const run = beginRun(name, trigger);
  try {
    if (cfg.private && GITHUB_TOKEN) await dokku(['git:auth', 'github.com', cfg.repo.split('/')[0], GITHUB_TOKEN]);
    await dokkuStream(['git:sync', '--build', name, `https://github.com/${cfg.repo}.git`, cfg.branch], (t) => runWrite(run, t));
    await runPredeploy(name, (t) => runWrite(run, t));
    result.ok = true;
  } catch (e) {
    result.ok = false; result.error = e.message.slice(-600);
  }
  endRun(run, result.ok, result.error);
  const data = loadAuto();
  if (data[name]) { data[name].last = result; saveAuto(data); }
}

// One deploy per app at a time; pushes arriving during a deploy trigger a single follow-up deploy
function queueDeploy(name, trigger = 'push') {
  if (running.has(name)) return rerun.add(name);
  running.add(name);
  deployApp(name, trigger).catch((e) => console.error(e)).finally(() => {
    running.delete(name);
    if (rerun.delete(name)) queueDeploy(name, trigger);
  });
}

app.get('/api/apps/:name/autodeploy', wrap(async (req, res) => {
  const cfg = loadAuto()[req.params.name];
  res.json({ webhookConfigured: !!GITHUB_WEBHOOK_SECRET, autoWebhook: !!(GITHUB_TOKEN && PUBLIC_URL && GITHUB_WEBHOOK_SECRET), deploying: running.has(req.params.name), config: cfg || null, source: sourceOf(req.params.name) });
}));

app.put('/api/apps/:name/autodeploy', wrap(async (req, res) => {
  const name = req.params.name;
  if (!APP_RE.test(name)) return res.status(400).json({ error: 'Invalid app name' });
  const repo = String(req.body.repo || '');
  const branch = String(req.body.branch || '');
  if (!GH_REPO_RE.test(repo)) return res.status(400).json({ error: 'Invalid repository (owner/name)' });
  if (!BRANCH_RE.test(branch)) return res.status(400).json({ error: 'Invalid branch name' });
  let isPrivate = false;
  if (GITHUB_TOKEN) isPrivate = !!(await gh(`/repos/${repo}`)).private;
  const data = loadAuto();
  data[name] = { repo, branch, private: isPrivate, last: (data[name] || {}).last, paths: (data[name] || {}).paths || [], ignore: (data[name] || {}).ignore || [], lastSkip: (data[name] || {}).lastSkip, webhook: await ensureWebhook(repo) };
  saveAuto(data);
  res.json(data[name]);
}));

const WATCH_RE = /^!?[A-Za-z0-9_.@+\-*\/ ]{1,200}$/;
app.put('/api/apps/:name/autodeploy/paths', wrap(async (req, res) => {
  const name = req.params.name, data = loadAuto();
  if (!APP_RE.test(name) || !data[name]) return res.status(404).json({ error: 'Auto deploy is not enabled for this app' });
  const clean = (v) => [...new Set((Array.isArray(v) ? v : []).map((x) => String(x).trim()).filter(Boolean))];
  const paths = clean(req.body.paths), ignore = clean(req.body.ignore).map((x) => x.replace(/^!/, ''));
  if (paths.length > 50 || ignore.length > 50) return res.status(400).json({ error: 'At most 50 patterns per list' });
  const bad = [...paths, ...ignore].find((x) => !WATCH_RE.test(x) || x.includes('..'));
  if (bad) return res.status(400).json({ error: `Invalid path: ${bad}` });
  data[name].paths = paths;
  data[name].ignore = ignore;
  saveAuto(data);
  res.json({ ok: true, paths, ignore });
}));

// Top-level files and folders of the repo, offered as suggestions for the watch list
app.get('/api/apps/:name/autodeploy/tree', wrap(async (req, res) => {
  const cfg = loadAuto()[req.params.name];
  if (!cfg || !GITHUB_TOKEN) return res.json({ entries: [] });
  const list = await gh(`/repos/${cfg.repo}/contents?ref=${encodeURIComponent(cfg.branch)}`);
  res.json({ entries: (Array.isArray(list) ? list : []).map((e) => ({ name: e.name, dir: e.type === 'dir' })).sort((a, b) => b.dir - a.dir || a.name.localeCompare(b.name)) });
}));

app.delete('/api/apps/:name/autodeploy', wrap(async (req, res) => {
  const data = loadAuto();
  const old = data[req.params.name];
  delete data[req.params.name];
  saveAuto(data);
  // Keep the webhook while another app still deploys from the same repo
  if (old && !Object.values(data).some((c) => c.repo.toLowerCase() === old.repo.toLowerCase())) await removeWebhook(old.repo);
  res.json({ ok: true });
}));

app.post('/api/apps/:name/autodeploy/run', wrap(async (req, res) => {
  if (!loadAuto()[req.params.name]) return res.status(404).json({ error: 'Auto deploy is not set up for this app' });
  queueDeploy(req.params.name, 'manual');
  res.status(202).json({ ok: true });
}));

// Re-runs the deploy of an app that already exists (e.g. its first build failed). Streams the build output,
// or with ?background=1 just starts it; the Manage page follows it through /deployments.
app.post('/api/apps/:name/redeploy', validApp, wrap(async (req, res) => {
  const name = req.params.name;
  const src = sourceOf(name);
  if (!src) return res.status(404).json({ error: 'The GitHub repository for this app is unknown. Enable auto deploy with owner/repo first.' });
  if (!GITHUB_TOKEN && src.private) return res.status(400).json({ error: 'GITHUB_TOKEN is not configured on the server' });
  if (building.has(name) || running.has(name)) return res.status(409).json({ error: 'A deploy is already running for this app' });
  const background = req.query.background === '1';
  const write = (t) => { if (!background && !res.writableEnded && !res.destroyed) res.write(t); };
  if (background) res.status(202).json({ ok: true });
  else { res.set({ 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' }); res.flushHeaders(); }
  const result = { at: new Date().toISOString() };
  building.add(name);
  const run = beginRun(name, 'redeploy');
  const both = (t) => { runWrite(run, t); write(t); };
  try {
    if (src.private) await dokku(['git:auth', 'github.com', src.repo.split('/')[0], GITHUB_TOKEN]);
    both(`\n-----> Deploying ${src.repo}@${src.branch}\n`);
    await dokkuStream(['git:sync', '--build', name, `https://github.com/${src.repo}.git`, src.branch], both);
    await runPredeploy(name, both);
    result.ok = true;
  } catch (e) {
    result.ok = false; result.error = e.message.slice(-600);
  }
  building.delete(name);
  endRun(run, result.ok, result.error);
  const data = loadAuto();
  if (data[name]) { data[name].last = result; saveAuto(data); }
  if (!background) { write(`\n::RESULT::${JSON.stringify(result)}\n`); res.end(); }
}));

// --- Database migrations: run the app's own migration command in a one-off container (dokku run) ---
const MIGRATIONS_FILE = path.join(path.dirname(DATA_FILE), 'migrations.json');
const loadMig = () => { try { return JSON.parse(fs.readFileSync(MIGRATIONS_FILE, 'utf8')); } catch { return {}; } };
const saveMig = (data) => fs.writeFileSync(MIGRATIONS_FILE, JSON.stringify(data, null, 2), { mode: 0o600 });
const migrating = new Set();
// Plain words only: the command is split on spaces and passed as separate arguments, never through a shell
const MIGRATE_CMD_RE = /^[A-Za-z0-9_@%+=:,./-]+( [A-Za-z0-9_@%+=:,./-]+)*$/;
const validCommand = (c) => typeof c === 'string' && c.length <= 200 && MIGRATE_CMD_RE.test(c);

app.get('/api/apps/:name/migration', validApp, wrap(async (req, res) => {
  res.json({ ...(loadMig()[req.params.name] || { command: '' }), running: migrating.has(req.params.name) });
}));

app.put('/api/apps/:name/migration', validApp, wrap(async (req, res) => {
  const command = String(req.body.command || '').trim();
  if (!validCommand(command)) return res.status(400).json({ error: 'Invalid command: use plain words only, e.g. npm run migrate:prod (no quotes, pipes or &&)' });
  const data = loadMig();
  data[req.params.name] = { ...data[req.params.name], command };
  saveMig(data);
  res.json(data[req.params.name]);
}));

// Streams the migration output as plain text; the last line is ::RESULT:: followed by JSON
app.post('/api/apps/:name/migrate', validApp, wrap(async (req, res) => {
  const name = req.params.name;
  const command = String(req.body.command || '').trim();
  if (!validCommand(command)) return res.status(400).json({ error: 'Invalid command: use plain words only, e.g. npm run migrate:prod (no quotes, pipes or &&)' });
  if (migrating.has(name)) return res.status(409).json({ error: 'A migration is already running for this app' });
  migrating.add(name);
  res.set({ 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  const write = (t) => { if (!res.writableEnded && !res.destroyed) res.write(t); };
  write(`-----> dokku run ${name} ${command}\n\n`);
  const result = { at: new Date().toISOString() };
  try {
    await dokkuStream(['run', name, ...command.split(' ')], write, 10 * 60 * 1000);
    result.ok = true;
  } catch (e) {
    result.ok = false;
    result.error = e.message.slice(-600);
  }
  const data = loadMig();
  data[name] = { ...data[name], command, last: result };
  saveMig(data);
  migrating.delete(name);
  write(`\n::RESULT::${JSON.stringify(result)}\n`);
  res.end();
}));

// --- Build settings (Render-style): root directory, build/start command, pre-deploy command ---
// Root -> builder build-dir. Build/start -> Nixpacks NIXPACKS_BUILD_CMD / NIXPACKS_START_CMD (the app is switched to the Nixpacks builder).
// Pre-deploy -> `dokku run` in a one-off container after the build, before the deploy is marked successful.
const BUILD_FILE = path.join(path.dirname(DATA_FILE), 'buildsettings.json');
const loadBuild = () => { try { return JSON.parse(fs.readFileSync(BUILD_FILE, 'utf8')); } catch { return {}; } };
const saveBuild = (data) => fs.writeFileSync(BUILD_FILE, JSON.stringify(data, null, 2), { mode: 0o600 });
const DEFAULT_BUILD_CMD = 'pip install -r requirements.txt', DEFAULT_START_CMD = 'gunicorn app:app';
const ROOT_RE = /^[A-Za-z0-9_.@+-]+(\/[A-Za-z0-9_.@+-]+)*$/;
const SHELL_CMD_RE = /^[^\x00-\x1f\x7f]{1,500}$/;

app.get('/api/apps/:name/build-settings', validApp, wrap(async (req, res) => {
  const saved = loadBuild()[req.params.name], b = saved || { build: DEFAULT_BUILD_CMD, start: DEFAULT_START_CMD };
  res.json({ root: b.root || '', build: b.build || '', start: b.start || '', predeploy: b.predeploy || '', isDefault: !saved });
}));

app.put('/api/apps/:name/build-settings', validApp, wrap(async (req, res) => {
  const name = req.params.name, body = req.body || {};
  const v = {};
  for (const k of ['root', 'build', 'start', 'predeploy']) v[k] = String(body[k] || '').trim();
  v.root = v.root.replace(/^\.?\/+|\/+$/g, '');
  if (v.root && (!ROOT_RE.test(v.root) || v.root.split('/').includes('..'))) return res.status(400).json({ error: 'Invalid root directory: use a relative path like apps/web' });
  for (const k of ['build', 'start']) if (v[k] && !SHELL_CMD_RE.test(v[k])) return res.status(400).json({ error: `Invalid ${k} command` });
  if (v.predeploy && !validCommand(v.predeploy)) return res.status(400).json({ error: 'Invalid pre-deploy command: use plain words only, e.g. npm run migrate:prod (no quotes, pipes or &&)' });
  const data = loadBuild(), prev = data[name] || {};
  await dokku(['builder:set', name, 'build-dir', ...(v.root ? [v.root] : [])]);
  const set = [], unset = [];
  // A gunicorn start command needs gunicorn installed; add it when the build doesn't mention it (pip install is a no-op if requirements.txt already has it)
  const needsGunicorn = /^gunicorn(\s|$)/.test(v.start) && !/gunicorn/.test(v.build);
  const effBuild = needsGunicorn ? [v.build, 'pip install gunicorn'].filter(Boolean).join(' && ') : v.build;
  (effBuild ? set : unset).push(...(effBuild ? [`NIXPACKS_BUILD_CMD=${effBuild}`] : ['NIXPACKS_BUILD_CMD']));
  (v.start ? set : unset).push(...(v.start ? [`NIXPACKS_START_CMD=${v.start}`] : ['NIXPACKS_START_CMD']));
  const nix = !!(effBuild || v.start);
  if (set.length) await dokku(['config:set', '--no-restart', name, ...set]);
  if (unset.length) await dokku(['config:unset', '--no-restart', name, ...unset]);
  if (nix) await dokku(['builder:set', name, 'selected', 'nixpacks']);
  else if (prev.nixpacks) await dokku(['builder:set', name, 'selected']);
  data[name] = { ...v, nixpacks: nix };
  saveBuild(data);
  res.json({ ...v, note: 'Saved. Applies from the next deploy.' });
}));

// --- Self-update (git pull) ---
const git = (args) => new Promise((resolve, reject) => {
  // safe.directory lets the service user pull even if the checkout is owned by someone else
  execFile('git', ['-c', `safe.directory=${__dirname}`, ...args], { cwd: __dirname, timeout: 60000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
    (err, stdout, stderr) => (err ? reject(new Error((stderr || err.message).trim())) : resolve(stdout.trim())));
});
let updating = false;

async function selfUpdate() {
  if (updating) throw Object.assign(new Error('An update is already running'), { status: 409 });
  updating = true;
  try {
    const before = await git(['rev-parse', 'HEAD']);
    const output = await git(['pull', '--ff-only']);
    const changed = (await git(['diff', '--name-only', before, 'HEAD'])).split('\n');
    let npmOutput = '';
    if (changed.some((f) => f === 'package.json' || f === 'package-lock.json')) {
      npmOutput = await new Promise((resolve, reject) =>
        execFile('npm', ['install', '--omit=dev'], { cwd: __dirname, timeout: 300000 }, (err, so, se) => (err ? reject(new Error(se || err.message)) : resolve(so))));
    }
    return { output, npmOutput, updated: before !== (await git(['rev-parse', 'HEAD'])), serverChanged: changed.some((f) => f && !f.startsWith('public/') && f !== 'README.md') };
  } finally {
    updating = false;
  }
}

// Auto-update: a push to the dashboard's own repo/branch (same GitHub webhook as app auto deploy) pulls and restarts
let selfRepo = null;
git(['config', '--get', 'remote.origin.url']).then((u) => { const m = u.match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/); selfRepo = m ? m[1].toLowerCase() : null; }).catch(() => {});
// Needs passwordless sudo for this command (or run the dashboard as root); otherwise exits so systemd Restart=always takes over
const SERVICE_NAME = /^[A-Za-z0-9_.@-]+$/.test(process.env.SERVICE_NAME || '') ? process.env.SERVICE_NAME : 'dokku-dashboard';
function restartService() {
  setTimeout(() => execFile('sudo', ['-n', 'systemctl', 'restart', SERVICE_NAME], { timeout: 30000 }, (err, so, se) => {
    if (!err) return;
    console.error(`sudo systemctl restart ${SERVICE_NAME} failed (${(se || err.message).trim()}); exiting for systemd to restart us`);
    process.exit(0);
  }), 500);
}
async function autoUpdateSelf(branch) {
  try {
    if (branch !== await git(['rev-parse', '--abbrev-ref', 'HEAD'])) return;
    const r = await selfUpdate();
    console.log(`auto-update: ${r.updated ? 'pulled' : 'already up to date'}${r.serverChanged ? ', restarting' : ''}`);
    if (r.updated && r.serverChanged) restartService();
  } catch (e) { console.error(`auto-update failed: ${e.message}`); }
}

// --- Resource usage history: `docker stats` is sampled every 15s and kept as per-minute peaks for 24h ---
const USAGE_FILE = path.join(path.dirname(DATA_FILE), 'usage.json');
const USAGE_KEEP_MS = 24 * 3600 * 1000;
let usage = (() => { try { return JSON.parse(fs.readFileSync(USAGE_FILE, 'utf8')); } catch { return {}; } })();
let usageError = null;
const toBytes = (s) => {
  const m = /^([\d.]+)\s*([KMGT]?i?B)/i.exec(s || '');
  if (!m) return 0;
  const u = m[2].toUpperCase();
  return Number(m[1]) * ({ B: 1, KB: 1e3, KIB: 1024, MB: 1e6, MIB: 1024 ** 2, GB: 1e9, GIB: 1024 ** 3, TB: 1e12, TIB: 1024 ** 4 }[u] || 1);
};

async function sampleUsage() {
  if (DOKKU_SSH_TARGET.startsWith('dokku@')) { usageError = 'Usage graphs need an SSH target that can run docker (e.g. root@localhost), not dokku@'; return; }
  const out = await dokku(['docker', 'stats', '--no-stream', '--format', '{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}'], undefined, { timeout: 20000, raw: true });
  usageError = null;
  const per = {};
  for (const l of lines(out)) {
    const [cname, cpu, mem] = l.split('\t');
    let app = (cname || '').split('.')[0];
    const redis = /^dokku\.redis\.([a-z0-9][a-z0-9_-]*)$/.exec(cname || ''); // dokku-redis containers are dokku.redis.<service>
    if (redis) app = `redis:${redis[1]}`;
    else if (!cname.includes('.') || !APP_RE.test(app)) continue; // dokku containers are <app>.<process>.<n>
    const e = per[app] || (per[app] = { cpu: 0, mem: 0 });
    e.cpu += parseFloat(cpu) || 0;
    e.mem += toBytes((mem || '').split('/')[0]);
  }
  const minute = Math.floor(Date.now() / 60000) * 60000;
  const cutoff = Date.now() - USAGE_KEEP_MS;
  for (const app of new Set([...Object.keys(usage), ...Object.keys(per)])) {
    const arr = (usage[app] || []).filter((b) => b.t >= cutoff);
    const cur = per[app] || { cpu: 0, mem: 0 }; // an app with no running container counts as 0
    const last = arr[arr.length - 1];
    if (last && last.t === minute) { last.cpu = Math.max(last.cpu, cur.cpu); last.mem = Math.max(last.mem, cur.mem); }
    else arr.push({ t: minute, cpu: cur.cpu, mem: cur.mem });
    usage[app] = arr.some((b) => b.cpu || b.mem) ? arr : undefined;
    if (!usage[app]) delete usage[app];
  }
}
let usageBusy = false;
const usageTick = async () => {
  if (usageBusy) return;
  usageBusy = true;
  try { await sampleUsage(); } catch (e) { usageError = e.message; } finally { usageBusy = false; }
};
setInterval(usageTick, 15000).unref();
setTimeout(usageTick, 3000).unref();
setInterval(() => { try { fs.writeFileSync(USAGE_FILE, JSON.stringify(usage)); } catch {} }, 5 * 60 * 1000).unref();
process.on('SIGTERM', () => { try { fs.writeFileSync(USAGE_FILE, JSON.stringify(usage)); } catch {} process.exit(0); });

app.get('/api/apps/:name/usage', validApp, wrap(async (req, res) => {
  res.json({ error: usageError, points: usage[req.params.name] || [] });
}));

app.get('/api/redis/:svc/usage', validSvc, wrap(async (req, res) => {
  res.json({ error: usageError, points: usage[`redis:${req.params.svc}`] || [] });
}));

app.listen(PORT, () => console.log(`dokku-dashboard listening on ${PORT}`));
