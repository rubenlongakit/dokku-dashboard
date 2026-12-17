const express = require('express');
const crypto = require('crypto');
const { execFile } = require('child_process');

const {
  DOKKU_SSH_TARGET,
  DOKKU_HOST = DOKKU_SSH_TARGET ? DOKKU_SSH_TARGET.split('@').pop() : 'dokku.example.com',
  SSH_KEY_PATH,
  DASHBOARD_USER = 'admin',
  DASHBOARD_PASSWORD,
  PORT = 3000,
} = process.env;

if (!DASHBOARD_PASSWORD || !DOKKU_SSH_TARGET) {
  console.error('DASHBOARD_PASSWORD and DOKKU_SSH_TARGET are required');
  process.exit(1);
}

const APP_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const KEY_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const PUBKEY_RE = /^(ssh-(rsa|ed25519)|ecdsa-sha2-nistp\d+|sk-[a-z0-9@.-]+) [A-Za-z0-9+/=]+( [^\r\n]*)?$/;

function dokku(args, input) {
  // dokku@host forced command takes args directly; other users need the dokku binary
  const remote = DOKKU_SSH_TARGET.startsWith('dokku@') ? args : ['dokku', ...args];
  const sshArgs = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new'];
  if (SSH_KEY_PATH) sshArgs.push('-i', SSH_KEY_PATH);
  sshArgs.push(DOKKU_SSH_TARGET, '--', ...remote.map((a) => `'${a.replace(/'/g, "'\\''")}'`));
  return new Promise((resolve, reject) => {
    const p = execFile('ssh', sshArgs, { timeout: 60000 }, (err, stdout, stderr) =>
      err ? reject(new Error((stderr || err.message).trim())) : resolve(stdout)
    );
    p.stdin.end(input || '');
  });
}

const safeEqual = (a, b) => {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
};

const app = express();
app.use((req, res, next) => {
  const [scheme, token] = (req.headers.authorization || '').split(' ');
  if (scheme === 'Basic' && token) {
    const decoded = Buffer.from(token, 'base64').toString();
    const i = decoded.indexOf(':');
    if (i >= 0 && safeEqual(decoded.slice(0, i), DASHBOARD_USER) && safeEqual(decoded.slice(i + 1), DASHBOARD_PASSWORD)) return next();
  }
  res.set('WWW-Authenticate', 'Basic realm="dokku-dashboard"').status(401).send('Authentication required');
});
app.use(express.json({ limit: '16kb' }));
app.use(express.static('public'));

const wrap = (fn) => (req, res) => fn(req, res).catch((e) => res.status(500).json({ error: e.message }));
const lines = (s) => s.split('\n').map((l) => l.trim()).filter(Boolean);

app.get('/api/apps', wrap(async (req, res) => {
  const out = await dokku(['apps:list']);
  res.json(lines(out).filter((l) => !l.startsWith('=====>')));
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

app.get('/api/apps/:name/instructions', (req, res) => {
  const n = req.params.name;
  if (!APP_RE.test(n)) return res.status(400).json({ error: 'Invalid app name' });
  res.json({
    steps: [
      { title: 'Add the dokku remote', cmd: `git remote add dokku dokku@${DOKKU_HOST}:${n}` },
      { title: 'Push to deploy', cmd: 'git push dokku main' },
      { title: 'GitHub Actions deploy', cmd: `uses: dokku/github-action@master\nwith:\n  git_remote_url: ssh://dokku@${DOKKU_HOST}/${n}\n  ssh_private_key: \${{ secrets.DOKKU_SSH_PRIVATE_KEY }}` },
    ],
  });
});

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

app.listen(PORT, () => console.log(`dokku-dashboard listening on ${PORT}`));
