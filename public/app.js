const $ = (id) => document.getElementById(id);
const DANGER = /^(delete|unset|remove|unlink|unexpose|stop)/i;
const el = (tag, text, props = {}) => {
  const node = Object.assign(document.createElement(tag), { textContent: text }, props);
  if (tag === 'button' && DANGER.test(text)) node.classList.add('danger');
  return node;
};
const loadingNode = (tag = 'p') => { const n = el(tag, ' Loading...', { className: 'hint loading' }); n.prepend(el('span', '', { className: 'spinner' })); return n; };
const emptyState = (ul, text) => ul.append(el('li', text, { className: 'empty' }));

async function api(path, opts = {}) {
  const r = await fetch(path, { ...opts, headers: { 'Content-Type': 'application/json' } });
  if (r.status === 204) return null;
  const data = await r.json();
  if (!r.ok) throw new Error(data.error || r.statusText);
  return data;
}
// Shows a spinner on the clicked/submitted button and disables the form's controls while the action runs
const guard = (fn) => async (...a) => {
  const err = $('err'); err.hidden = true;
  const ev = a[0] && a[0].target ? a[0] : null;
  const btn = ev && (ev.submitter || (ev.currentTarget && ev.currentTarget.tagName === 'BUTTON' ? ev.currentTarget : null));
  const form = btn && btn.form;
  const locked = [...(form ? form.querySelectorAll('input,select,button') : btn ? [btn] : [])].filter((c) => !c.disabled);
  locked.forEach((c) => { c.disabled = true; });
  if (btn) btn.classList.add('busy');
  try { await fn(...a); } catch (e) {
    document.querySelectorAll('.loading').forEach((n) => n.remove());
    err.textContent = e.message; err.hidden = false;
  } finally {
    locked.forEach((c) => { if (!c.dataset.keepDisabled) c.disabled = false; });
    if (btn) btn.classList.remove('busy');
  }
};

const STATES = { running: ['running', 'ok'], stopped: ['stopped', 'warn'], partial: ['partial', 'warn'], deploying: ['deploying...', 'warn'], undeployed: ['not deployed', ''] };
const stateOf = (r) => r.Deployed === 'false' ? 'undeployed' : r.Running === 'true' ? 'running' : r.Running === 'mixed' ? 'partial' : 'stopped';
function statusBadge(app, state) {
  const b = el('span', '', { className: 'badge live-status' });
  b.dataset.app = app;
  setBadge(b, state);
  return b;
}
function setBadge(b, state) {
  const [text, cls] = STATES[state] || ['unknown', ''];
  b.textContent = text;
  b.className = `badge live-status ${cls}${state === 'deploying' ? ' pulse' : ''}`;
}

// Polls app states every few seconds while the apps list or an app page is visible
let lastLive = 0;
const fmtDuration = (ms) => {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
};
const ago = (sec) => {
  const d = Math.max(0, Date.now() / 1000 - sec);
  if (d < 60) return 'just now';
  for (const [n, u] of [[86400, 'd'], [3600, 'h'], [60, 'm']]) if (d >= n) return `${Math.floor(d / n)}${u} ago`;
};
let deployInfo = { at: 0, data: {} };
async function refreshStatus() {
  const infos = document.querySelectorAll('.live');
  const show = (text, cls) => infos.forEach((i) => { i.textContent = text; i.className = `hint live ${cls}`; });
  try {
    // deploy info changes rarely and costs another dokku call, so it is refreshed far less often than the status
    if (Date.now() - deployInfo.at > 30000) deployInfo = { at: Date.now(), data: await api('/api/apps/deploys').catch(() => deployInfo.data) };
    const states = await api('/api/apps/status'), deploys = deployInfo.data;
    for (const b of document.querySelectorAll('.live-status[data-app]')) if (states[b.dataset.app]) setBadge(b, states[b.dataset.app]);
    for (const b of document.querySelectorAll('button[data-redeploy]')) {
      const n = b.dataset.redeploy;
      b.hidden = !(states[n] === 'undeployed' && deploys[n] && deploys[n].source);
    }
    for (const s of document.querySelectorAll('.deployed[data-app]')) {
      const d = deploys[s.dataset.app] || {}, state = states[s.dataset.app], t = d.finished || d.started;
      s.textContent = state === 'deploying' ? 'deploying now...'
        : !t ? '' : d.ms !== undefined ? `${d.ok ? 'deployed' : 'deploy failed'} ${ago(t)}, took ${fmtDuration(d.ms)}` : `deployed ${ago(t)}`;
      s.title = t ? new Date(t * 1000).toLocaleString() : '';
    }
    lastLive = Date.now();
    show(`\u25CF live, updated ${new Date().toLocaleTimeString()}`, 'ok');
  } catch {
    show('\u25CF offline, retrying...', 'off');
  }
}
setInterval(() => {
  const watching = [...document.querySelectorAll('.live-status[data-app]')].some((b) => b.offsetParent);
  if (!document.hidden && watching) refreshStatus();
}, 10000);
document.addEventListener('visibilitychange', () => { if (!document.hidden && Date.now() - lastLive > 5000) refreshStatus(); });

// Opens the app's first URL in a new tab. The tab is opened synchronously so popup blockers allow it.
// App URLs are prefetched so the common case opens instantly instead of waiting for an ssh round trip
const urlCache = new Map();
const webUrl = (list) => (list || []).find((u) => /^https?:\/\//.test(u));
const prefetchUrls = () => api('/api/apps/urls').then((all) => { for (const [n, l] of Object.entries(all)) urlCache.set(n, l); }).catch(() => {});
const openApp = (name) => async () => {
  const cached = webUrl(urlCache.get(name));
  if (cached) return void window.open(cached, '_blank', 'noopener');
  const w = window.open('', '_blank');
  if (w) w.opener = null;
  try {
    const url = webUrl((await api(`/api/apps/${name}/info`)).urls);
    if (!url) throw new Error(`${name} has no URL yet (deploy it first)`);
    if (w) w.location.href = url; else window.open(url, '_blank', 'noopener');
  } catch (e) { if (w) w.close(); throw e; }
};

// Streams a redeploy of an existing app into a log element and returns the final result
async function runRedeploy(name, log) {
  log.hidden = false; log.textContent = 'Starting...';
  const r = await fetch(`/api/apps/${name}/redeploy`, { method: 'POST' });
  if (!r.ok) { log.hidden = true; throw new Error((await r.json()).error || r.statusText); }
  return readStream(r, log);
}

const loadApps = guard(async () => {
  const ul = $('apps'); ul.replaceChildren(loadingNode('li'));
  const names = await api('/api/apps');
  ul.replaceChildren(); // also clears rows from an overlapping load
  if (!names.length) emptyState(ul, 'No apps yet. Create one above.');
  for (const name of names) {
    const li = el('li', '');
    const left = el('span', '', { className: 'app-left' });
    const badge = statusBadge(name, 'undeployed');
    badge.textContent = '...';
    const dep = el('span', '', { className: 'sub deployed' });
    dep.dataset.app = name;
    left.append(el('span', name, { className: 'name' }), badge, dep);
    li.append(left);
    const box = el('span', '', { className: 'actions' });
    const redeploy = el('button', 'Redeploy', { className: 'primary', hidden: true, title: 'This app is not deployed; retry the deploy', onclick: () => { currentApp = name; appTab = 'deploy'; location.hash = `app/${name}`; } });
    redeploy.dataset.redeploy = name;
    box.append(redeploy, el('button', 'Open', { title: 'Open the app in a new tab', onclick: guard(openApp(name)) }),
      el('button', 'Manage', { onclick: () => { location.hash = `app/${name}`; } }),
      el('button', 'Delete', { onclick: guard(async () => { if (confirm(`Destroy ${name}?`)) { await api(`/api/apps/${name}`, { method: 'DELETE' }); loadApps(); loadDbs(); } }) }));
    li.append(box); ul.append(li);
  }
  refreshStatus();
  prefetchUrls();
});

const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body || {}) });
const backButton = (tab, label) => el('button', `\u2190 Back to ${label}`, { className: 'back', onclick: () => { location.hash = tab; } });

// Reads a streamed text response (output followed by a ::RESULT:: JSON line) into a log element
async function readStream(r, log) {
  const reader = r.body.getReader(), dec = new TextDecoder();
  let text = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    text += dec.decode(value, { stream: true });
    const atBottom = log.scrollTop + log.clientHeight >= log.scrollHeight - 20;
    log.textContent = text.split('\n::RESULT::')[0];
    if (atBottom) log.scrollTop = log.scrollHeight;
  }
  const m = text.match(/::RESULT::(.*)\s*$/);
  return m ? JSON.parse(m[1]) : { ok: false, error: 'Connection lost before the migration finished' };
}

// .env text for export; values that would not survive a plain KEY=value line are written as JSON-quoted strings (parseEnvText reads them back)
function envToText(config, format) {
  if (format === 'json') return JSON.stringify(config, null, 2) + '\n';
  return Object.entries(config).map(([k, v]) => `${k}=${/[\r\n]|^\s|\s$|^["']|["']$/.test(v) ? JSON.stringify(v) : v}`).join('\n') + '\n';
}
async function copyToClipboard(text) {
  try { await navigator.clipboard.writeText(text); } catch {
    const ta = el('textarea', '', { value: text }); document.body.append(ta); ta.select();
    const ok = document.execCommand('copy'); ta.remove(); if (!ok) throw new Error('Could not copy to the clipboard');
  }
}

function parseEnvText(text, lenient = false) {
  text = text.trim();
  if (!text) throw new Error('Paste JSON or KEY=value lines first');
  if (text.startsWith('{')) {
    let obj;
    try { obj = JSON.parse(text); } catch (e) { throw new Error(`Invalid JSON: ${e.message}`); }
    return obj;
  }
  const vars = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim().replace(/^export\s+/, '');
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf('=');
    if (i < 1) { if (lenient) continue; throw new Error(`Cannot parse line: ${raw}`); }
    let v = line.slice(i + 1).trim();
    if (/^".*"$/.test(v)) { try { v = JSON.parse(v); } catch { v = v.slice(1, -1); } }
    else if (/^'.*'$/.test(v)) v = v.slice(1, -1);
    vars[line.slice(0, i).trim()] = v;
  }
  return vars;
}

const SECRET_KEY_RE = /(SECRET|TOKEN|PASSWORD|PASSWD|SALT|PRIVATE|API_?KEY|ENCRYPTION|SIGNING|AUTH_KEY|^KEY$|_KEY$)/i;
const PLACEHOLDER_RE = /^(|changeme|change[-_ ]me|your[-_a-z0-9 ]*|xxx+|\*+|secret|password|todo|replace[-_a-z0-9 ]*|<.*>)$/i;
const randomHex = (bytes = 32) => [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
// Turns an example env file into KEY=value lines, generating secrets and production defaults
function envFromExample(text, { hasDb }) {
  const vars = parseEnvText(text, true);
  const lines = [];
  for (const [k, v] of Object.entries(vars)) {
    if (hasDb && k === 'DATABASE_URL') continue;
    if (k === 'PORT') continue;
    let val = v;
    if (SECRET_KEY_RE.test(k) && PLACEHOLDER_RE.test(v.trim())) val = randomHex();
    else if (/(^|_)(ENV|ENVIRONMENT)$/.test(k) && /^dev/i.test(v)) val = 'production';
    lines.push(`${k}=${val}`);
  }
  return lines.join('\n');
}

let appTab = 'overview', currentApp = '';
async function showApp(name) {
  if (name !== currentApp) { currentApp = name; appTab = 'overview'; }
  const [info, config, domains, le] = await Promise.all([
    api(`/api/apps/${name}/info`), api(`/api/apps/${name}/config`),
    api(`/api/apps/${name}/domains`), api(`/api/apps/${name}/letsencrypt`).catch((e) => ({ unavailable: e.message }))]);
  urlCache.set(name, info.urls);
  const page = $('page');
  page.replaceChildren(backButton('apps', 'apps'));
  const refresh = () => guard(() => showApp(name))();
  const PANELS = [['overview', 'Overview'], ['deploy', 'Deploy'], ['domains', 'Domains & HTTPS'], ['env', 'Environment'], ['logs', 'Logs']];
  const panels = Object.fromEntries(PANELS.map(([id]) => [id, el('div', '', { className: 'subpanel', hidden: id !== appTab })]));
  const card = (id, title) => { const c = el('div', '', { className: 'section' }); c.append(el('h4', title)); panels[id].append(c); return c; };
  let box = page;

  const head = el('div', '', { className: 'app-head' });
  const title = el('div', '', { className: 'app-title' });
  title.append(el('h3', name), statusBadge(name, stateOf(info.report)), el('span', '', { className: 'hint live' }));
  head.append(title);
  if (info.urls.length) {
    const chips = el('div', '', { className: 'chips' });
    for (const u of info.urls) chips.append(/^https?:\/\//.test(u) ? el('a', u.replace(/^https?:\/\//, ''), { className: 'chip', href: u, target: '_blank', rel: 'noopener noreferrer', title: u }) : el('span', u, { className: 'chip' }));
    head.append(chips);
  }
  const ctl = el('div', '', { className: 'toolbar' });
  ctl.append(el('button', 'Open', { className: 'primary', title: 'Open the app in a new tab', onclick: guard(openApp(name)) }));
  for (const a of ['restart', 'start', 'stop', 'rebuild']) {
    ctl.append(el('button', a[0].toUpperCase() + a.slice(1), { onclick: guard(async () => {
      await post(`/api/apps/${name}/${a}`);
      if (a === 'rebuild') appTab = 'overview'; // the live build log is on the Overview tab
      refresh();
    }) }));
  }
  head.append(ctl);
  const subtabs = el('div', '', { className: 'subtabs', role: 'tablist' });
  for (const [id, label] of PANELS) {
    subtabs.append(el('button', label, { className: `subtab${id === appTab ? ' active' : ''}`, onclick: () => {
      appTab = id;
      for (const [pid] of PANELS) panels[pid].hidden = pid !== id;
      for (const t of subtabs.children) t.classList.toggle('active', t.textContent === label);
    } }));
  }
  page.append(head, subtabs, ...PANELS.map(([id]) => panels[id]));

  const mem = await api(`/api/apps/${name}/memory`);
  box = card('deploy', 'Build & start');
  const bs = await api(`/api/apps/${name}/build-settings`);
  box.append(el('p', 'Render-style settings. Root directory is where the app lives in the repo (leave empty for the repo root). Build and start commands use the Nixpacks builder (NIXPACKS_BUILD_CMD / NIXPACKS_START_CMD); the build and start commands are pre-filled with the defaults pip install -r requirements.txt and gunicorn app:app until you save; clear both to keep auto-detection or your Dockerfile. The pre-deploy command (e.g. npm run migrate:prod) runs in a one-off container after the build; if it fails the deploy is marked failed. If the start command is gunicorn and the build command does not install it, pip install gunicorn is added to the build automatically. All optional, applied from the next deploy.', { className: 'hint' }));
  const buildForm = el('form', '', { className: 'bs-form' });
  const bf = {};
  for (const [k, label, ph] of [['root', 'Root directory', 'apps/web'], ['build', 'Build command', 'npm ci && npm run build'], ['start', 'Start command', 'npm start'], ['predeploy', 'Pre-deploy command (optional)', 'npm run migrate:prod']]) {
    bf[k] = el('input', '', { placeholder: ph, value: bs[k], autocomplete: 'off', spellcheck: false });
    const f = el('label', label, { className: 'field wide' }); f.append(bf[k]);
    buildForm.append(f);
  }
  const buildStat = el('p', '', { className: 'hint' });
  buildForm.append(el('button', 'Save', { className: 'primary', type: 'submit' }));
  buildForm.onsubmit = guard(async (e) => {
    e.preventDefault();
    const r = await api(`/api/apps/${name}/build-settings`, { method: 'PUT', body: JSON.stringify({ root: bf.root.value, build: bf.build.value, start: bf.start.value, predeploy: bf.predeploy.value }) });
    buildStat.textContent = r.note;
  });
  box.append(buildForm, buildStat);

  box = card('deploy', 'Memory limit');
  box.append(el('p', 'Caps how much RAM the app\'s containers can use (e.g. 512m or 1g); a container over the limit is killed and restarted. Leave empty for no limit. Takes effect when the app restarts.', { className: 'hint' }));
  const memForm = el('form', '', { className: 'row' });
  const memLimit = el('input', '', { placeholder: 'e.g. 512m (empty = no limit)', value: mem.limit || '', size: 24, 'aria-label': 'Memory limit' });
  const memRestart = el('input', '', { type: 'checkbox', checked: true });
  const memRl = el('label', ' Restart now'); memRl.prepend(memRestart);
  const memStat = el('p', '', { className: 'hint' });
  memForm.append(memLimit, memRl, el('button', 'Save', { className: 'primary', type: 'submit' }));
  memForm.onsubmit = guard(async (e) => {
    e.preventDefault();
    memStat.textContent = memRestart.checked ? 'Saving and restarting...' : 'Saving...';
    await api(`/api/apps/${name}/memory`, { method: 'PUT', body: JSON.stringify({ limit: memLimit.value, restart: memRestart.checked }) });
    memStat.textContent = memRestart.checked ? 'Saved and restarted.' : 'Saved. Applies on the next restart or deploy.';
  });
  box.append(memForm, memStat);

  const sp = await api(`/api/apps/${name}/speed`);
  box = card('deploy', 'Deploy speed');
  box.append(el('p', 'After the new container starts, Dokku waits and checks it before switching traffic. Lower values make deploys faster; skipping the checks is fastest but a broken release goes live. Applies from the next deploy.', { className: 'hint' }));
  const sform = el('form', '', { className: 'row' });
  const sf = {};
  for (const [k, label, ph] of [['wait', 'Wait (s)', '5'], ['timeout', 'Timeout (s)', '30'], ['attempts', 'Attempts', '5']]) {
    sf[k] = el('input', '', { type: 'number', min: k === 'attempts' ? 0 : 1, placeholder: ph, value: sp[k] || '', title: label, 'aria-label': label });
    const f = el('label', label, { className: 'field' }); f.append(sf[k]);
    sform.append(f);
  }
  const sstat = el('p', '', { className: 'hint' });
  const skip = el('input', '', { type: 'checkbox', checked: sp.skip });
  const skl = el('label', ' Skip checks'); skl.prepend(skip);
  const fast = el('button', 'Fast preset', { type: 'button', onclick: () => { sf.wait.value = 3; sf.timeout.value = 10; sf.attempts.value = 3; } });
  const srow = el('div', '', { className: 'row full' });
  srow.append(skl, fast, el('button', 'Save', { className: 'primary', type: 'submit' }));
  sform.append(srow);
  sform.onsubmit = guard(async (e) => {
    e.preventDefault();
    await api(`/api/apps/${name}/speed`, { method: 'PUT', body: JSON.stringify({ wait: sf.wait.value, timeout: sf.timeout.value, attempts: sf.attempts.value, skip: skip.checked }) });
    sstat.textContent = 'Saved. Applies from the next deploy.';
  });
  box.append(sform, sstat);

  const ad = await api(`/api/apps/${name}/autodeploy`);
  const mig = await api(`/api/apps/${name}/migration`);
  box = card('deploy', 'Database migration');
  const mform = el('form', '', { className: 'row' });
  const mcmd = el('input', '', { placeholder: 'npm run migrate:prod', value: mig.command || '', required: true, size: 40 });
  const mrun = el('button', mig.running ? 'Migration running...' : 'Run migration', { className: 'primary', disabled: mig.running });
  mform.append(mcmd, mrun);
  const mlog = el('pre', '', { className: 'log', hidden: true });
  mform.onsubmit = guard(async (e) => {
    e.preventDefault();
    if (!confirm(`Run "${mcmd.value}" in a one-off container for ${name}? Make sure it is safe to run against the live database.`)) return;
    mlog.hidden = false; mlog.textContent = 'Starting...';
    const r = await fetch(`/api/apps/${name}/migrate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ command: mcmd.value }) });
    if (!r.ok) { mlog.hidden = true; throw new Error((await r.json()).error || r.statusText); }
    const result = await readStream(r, mlog);
    if (!result.ok) throw new Error(`Migration failed: ${result.error}`);
    mlog.append('\nMigration finished successfully.');
  });
  box.append(mform);
  if (mig.last) {
    const lp = el('p', '', { className: 'hint' });
    lp.append('Last run: ', el('span', mig.last.ok ? 'succeeded' : 'failed', { className: `badge ${mig.last.ok ? 'ok' : 'warn'}` }), ` ${new Date(mig.last.at).toLocaleString()}`);
    box.append(lp);
  }
  box.append(mlog, el('p', 'Runs with dokku run in a one-off container using the app\'s environment (including DATABASE_URL). The app must already be deployed. Plain words only, no pipes or &&.', { className: 'hint' }));

  box = card('deploy', 'Auto deploy (GitHub)');
  if (ad.config) {
    const c = ad.config, l = c.last;
    const p = el('p', '');
    p.append(`Deploys ${c.repo} (${c.branch}) on every push. `,
      ad.deploying ? el('span', 'deploying...', { className: 'badge warn' })
        : l ? el('span', `last deploy ${l.ok ? 'ok' : 'failed'} ${new Date(l.at).toLocaleString()}`, { className: `badge ${l.ok ? 'ok' : 'warn'}` }) : '');
    box.append(p);
    if (l && !l.ok) box.append(el('pre', l.error));
    const arow = el('div', '', { className: 'row' });
    arow.append(el('button', 'Deploy now', { onclick: guard(async () => { await post(`/api/apps/${name}/autodeploy/run`); setTimeout(refresh, 1000); }) }),
      el('button', 'Disable auto deploy', { onclick: guard(async () => { await api(`/api/apps/${name}/autodeploy`, { method: 'DELETE' }); refresh(); }) }));
    box.append(arow);
    if (c.lastSkip) box.append(el('p', `Last push skipped ${new Date(c.lastSkip.at).toLocaleString()}: none of the ${c.lastSkip.files} changed files are watched.`, { className: 'hint' }));
    box.append(el('p', 'Watch paths: only rebuild when a pushed commit changes one of these. Ignore: changes to these never rebuild, even inside a watched folder. One per line: a folder (src/), a file (package.json), or a pattern (*.js, src/**). Empty watch list = every push deploys. Deploy now and Redeploy always build.', { className: 'hint' }));
    const ta = el('textarea', '', { rows: 6, placeholder: 'src/\npackage.json\nDockerfile' });
    ta.value = (c.paths || []).join('\n');
    const ig = el('textarea', '', { rows: 6, placeholder: 'docs/\n*.md\n.github/' });
    ig.value = (c.ignore || []).join('\n');
    const sug = el('div', '', { className: 'row' });
    api(`/api/apps/${name}/autodeploy/tree`).then((t) => t.entries.slice(0, 30).forEach((e) => sug.append(el('button', e.name + (e.dir ? '/' : ''), { className: 'chip', onclick: () => {
      const v = e.name + (e.dir ? '/' : ''), cur = ta.value.split('\n').map((x) => x.trim()).filter(Boolean);
      if (!cur.includes(v)) ta.value = [...cur, v].join('\n');
    } })))).catch(() => {});
    const lists = el('div', '', { className: 'path-lists' });
    const wcol = el('div', ''), icol = el('div', '');
    wcol.append(el('h4', 'Watch paths'), ta, sug);
    icol.append(el('h4', 'Ignore'), ig);
    lists.append(wcol, icol);
    box.append(lists, el('button', 'Save watch paths', { onclick: guard(async () => {
      await api(`/api/apps/${name}/autodeploy/paths`, { method: 'PUT', body: JSON.stringify({ paths: ta.value.split('\n'), ignore: ig.value.split('\n') }) }); refresh();
    }) }));
    if (c.webhook) box.append(el('p', `GitHub webhook: ${c.webhook.message}`, { className: 'hint' }));
    if (!ad.autoWebhook) box.append(el('p', ad.webhookConfigured
      ? `Add a webhook in the GitHub repo (Settings > Webhooks): URL ${location.origin}/api/webhooks/github, content type application/json, secret = GITHUB_WEBHOOK_SECRET, event "push".`
      : 'Set GITHUB_WEBHOOK_SECRET in .env and restart, then add a push webhook in the GitHub repo pointing at /api/webhooks/github.', { className: 'hint' }));
  } else {
    const aform = el('form', '', { className: 'row' });
    const ar = el('input', '', { placeholder: 'owner/repo', required: true }), ab = el('input', '', { placeholder: 'branch', value: 'main', required: true });
    aform.append(ar, ab, el('button', 'Enable auto deploy'));
    aform.onsubmit = guard(async (e) => { e.preventDefault(); await api(`/api/apps/${name}/autodeploy`, { method: 'PUT', body: JSON.stringify({ repo: ar.value, branch: ab.value }) }); refresh(); });
    box.append(aform);
  }

  box = card('domains', 'Domains');
  const dtable = el('table', '');
  for (const d of domains) {
    const tr = el('tr', ''), ac = el('td', '');
    ac.append(el('button', 'Remove', { onclick: guard(async () => { await api(`/api/apps/${name}/domains/${d}`, { method: 'DELETE' }); refresh(); }) }));
    tr.append(el('td', d), ac); dtable.append(tr);
  }
  box.append(dtable);
  const dform = el('form', '', { className: 'row' }), di = el('input', '', { placeholder: 'app.example.com', required: true });
  dform.append(di, el('button', 'Add domain'));
  dform.onsubmit = guard(async (e) => {
    e.preventDefault();
    const added = di.value.trim().toLowerCase();
    await post(`/api/apps/${name}/domains`, { domain: added });
    if (le.enabled && confirm(`Recreate the HTTPS certificate now so it includes ${added}? Its DNS record must already point at this server.`)) await post(`/api/apps/${name}/letsencrypt/enable`);
    refresh();
  });
  box.append(dform, el('p', 'Point the domain\'s DNS A record at this server before enabling HTTPS.', { className: 'hint' }));

  box = card('domains', 'HTTPS (Let\'s Encrypt)');
  if (le.unavailable) {
    box.append(el('p', `Let's Encrypt is not available: ${le.unavailable}`, { className: 'hint' }),
      el('pre', 'sudo dokku plugin:install https://github.com/dokku/dokku-letsencrypt.git'));
  } else {
    const hs = el('p', '');
    hs.append('Certificate: ', el('span', le.enabled ? 'active' : 'not enabled', { className: `badge ${le.enabled ? 'ok' : 'warn'}` }),
      le.enabled && le.expires ? ` expires ${le.expires}${le.remaining ? ` (${le.remaining})` : ''}` : '');
    const hrow = el('div', '', { className: 'row' });
    hrow.append(el('button', le.enabled ? 'Recreate certificate (all domains)' : 'Enable HTTPS', { className: 'primary', onclick: guard(async () => { await post(`/api/apps/${name}/letsencrypt/enable`); refresh(); }) }));
    if (le.enabled) hrow.append(el('button', 'Disable HTTPS', { onclick: guard(async () => { if (confirm(`Disable HTTPS for ${name}?`)) { await post(`/api/apps/${name}/letsencrypt/disable`); refresh(); } }) }));
    box.append(hs);
    const missing = le.enabled && le.covered ? domains.filter((d) => !le.covered.includes(d)) : [];
    if (missing.length) box.append(el('p', `The certificate does not include: ${missing.join(', ')}. Recreate it to add them (their DNS must point at this server).`, { className: 'badge warn' }));
    else if (le.enabled && !le.covered) box.append(el('p', 'Added a domain after the certificate was issued? Recreate the certificate so it covers every domain.', { className: 'hint' }));
    box.append(hrow);
    const eform = el('form', '', { className: 'row' }), ei = el('input', '', { type: 'email', placeholder: 'account email (global)', required: true });
    eform.append(ei, el('button', 'Set email'), el('button', 'Enable auto-renew', { type: 'button', onclick: guard(async () => { await post('/api/letsencrypt/auto-renew'); alert('Auto-renew cron job enabled'); }) }));
    eform.onsubmit = guard(async (e) => { e.preventDefault(); await api('/api/letsencrypt/email', { method: 'PUT', body: JSON.stringify({ email: ei.value }) }); alert('Email saved'); });
    box.append(eform, el('p', 'Set the email once before the first certificate. Ports 80 and 443 must be reachable from the internet.', { className: 'hint' }));
  }

  box = card('env', 'Environment variables');
  const table = el('table', '');
  for (const [k, v] of Object.entries(config)) {
    const tr = el('tr', ''), kc = el('td', k), vc = el('td', ''), ac = el('td', '');
    let shown = false;
    const vtext = el('span', '••••••••', { title: 'Hidden' });
    const toggle = el('button', 'Show', { type: 'button', onclick: () => { shown = !shown; vtext.textContent = shown ? v : '••••••••'; toggle.textContent = shown ? 'Hide' : 'Show'; } });
    vc.append(vtext);
    const copy = el('button', 'Copy', { type: 'button', onclick: guard(async () => {
      await copyToClipboard(v);
      copy.textContent = 'Copied'; setTimeout(() => { copy.textContent = 'Copy'; }, 1500);
    }) });
    const edit = el('button', 'Edit', { type: 'button', onclick: () => { ki.value = k; vi.value = v; vi.focus(); form.scrollIntoView({ block: 'center' }); } });
    ac.append(toggle, copy, edit);
    ac.append(el('button', 'Unset', { onclick: guard(async () => { await api(`/api/apps/${name}/config/${k}${restartBox.checked ? '' : '?restart=0'}`, { method: 'DELETE' }); refresh(); }) }));
    tr.append(kc, vc, ac); table.append(tr);
  }
  box.append(table);
  const restartBox = el('input', '', { type: 'checkbox', checked: true });
  const restartLabel = el('label', '', { className: 'hint' });
  restartLabel.append(restartBox, ' Restart the app to apply changes');
  const form = el('form', '', { className: 'row' }), ki = el('input', '', { placeholder: 'KEY', required: true }), vi = el('input', '', { placeholder: 'value' });
  const gen = el('button', 'Generate', { type: 'button', title: 'Fill the value with a random 64-character hex string (e.g. for JWT_SECRET)', onclick: () => {
    vi.value = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('');
  } });
  form.append(ki, vi, gen, el('button', 'Set variable'));
  form.onsubmit = guard(async (e) => { e.preventDefault(); await api(`/api/apps/${name}/config`, { method: 'PUT', body: JSON.stringify({ key: ki.value, value: vi.value, restart: restartBox.checked }) }); refresh(); });
  box.append(form, restartLabel);
  box.append(el('h4', 'Bulk import'));
  const bulk = el('textarea', '', { rows: 6, placeholder: '{"KEY": "value", "OTHER": "value"}\n\nor KEY=value lines (.env format)', spellcheck: false, className: 'bulk' });
  const bform = el('form', '');
  bform.append(bulk, el('div', '', { className: 'row' }), el('p', 'Existing variables with the same name are overwritten. The app restarts once.', { className: 'hint' }));
  bform.children[1].append(el('button', 'Import variables', { className: 'primary' }));
  bform.onsubmit = guard(async (e) => {
    e.preventDefault();
    const vars = parseEnvText(bulk.value);
    await api(`/api/apps/${name}/config/bulk`, { method: 'POST', body: JSON.stringify({ vars, restart: restartBox.checked }) });
    refresh();
  });
  box.append(bform);
  box.append(el('h4', 'Export'));
  const xrow = el('div', '', { className: 'row' });
  const xfmt = el('select', '');
  xfmt.append(el('option', '.env (KEY=value)', { value: 'env' }), el('option', 'JSON', { value: 'json' }));
  const xcopy = el('button', 'Copy all', { type: 'button', onclick: guard(async () => {
    await copyToClipboard(envToText(config, xfmt.value));
    xcopy.textContent = 'Copied'; setTimeout(() => { xcopy.textContent = 'Copy all'; }, 1500);
  }) });
  const xsave = el('button', 'Save to file', { type: 'button', onclick: () => {
    const json = xfmt.value === 'json';
    const a = el('a', '', { href: URL.createObjectURL(new Blob([envToText(config, xfmt.value)], { type: json ? 'application/json' : 'text/plain' })), download: json ? `${name}-env.json` : `${name}.env` });
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  } });
  xrow.append(xfmt, xcopy, xsave);
  box.append(xrow, el('p', Object.keys(config).length ? 'Exports every variable of this app with its real value, including secrets, so keep the file private. The .env file can be imported again with Bulk import.' : 'No variables to export yet.', { className: 'hint' }));
  if (!Object.keys(config).length) [xcopy, xsave].forEach((b) => { b.disabled = true; b.dataset.keepDisabled = '1'; });

  box = card('logs', 'Logs');
  const logs = el('pre', '');
  box.append(el('button', 'Refresh last 100 lines', { onclick: guard(async () => { logs.textContent = await (await fetch(`/api/apps/${name}/logs?num=100`)).text(); }) }), logs);

  box = card('logs', "Let's Encrypt log");
  const lelog = el('pre', '', { className: 'log' }), lehead = el('p', '', { className: 'hint' });
  const loadLe = guard(async () => {
    const d = await api(`/api/apps/${name}/letsencrypt/log`);
    lehead.textContent = d ? `Last ${d.action} attempt ${new Date(d.at).toLocaleString()}: ${d.ok ? 'succeeded' : 'failed'}` : 'No Let\u2019s Encrypt attempt recorded yet. Enable HTTPS on the Domains tab and the output will show up here.';
    lelog.textContent = d ? d.output || '(no output)' : '';
    lelog.hidden = !d;
  });
  box.append(el('button', 'Refresh', { onclick: loadLe }), lehead, lelog);
  loadLe();

  const summary = el('div', '', { className: 'tiles' });
  const tile = (label, value) => { const t = el('div', '', { className: 'tile' }); t.append(el('span', label, { className: 'hint' })); t.append(value); summary.append(t); };
  tile('Domains', el('strong', String(domains.length)));
  tile('HTTPS', le.unavailable ? el('strong', 'n/a') : el('span', le.enabled ? 'active' : 'not enabled', { className: `badge ${le.enabled ? 'ok' : 'warn'}` }));
  tile('Auto deploy', ad.config ? el('strong', `${ad.config.branch}`) : el('strong', 'off'));
  tile('Env variables', el('strong', String(Object.keys(config).length)));
  panels.overview.prepend(summary);
  internalCard(card('overview', 'Internal address'), name);
  usageCard(card('overview', 'Resource usage'), name);
  deploymentsCard(card('overview', 'Deployments'), name, ad.source, info.report.Deployed === 'false', refresh);
}

// CPU and memory graphs per app. The server keeps per-minute peaks for 24h, so the lines show the peak in each minute.
function usageChart(points, from, to, key, fmt, color) {
  const W = 600, H = 140, L = 44, B = 18, T = 8, R = 6;
  const pts = points.filter((p) => p.t >= from);
  const max = Math.max(...pts.map((p) => p[key]), 0) || 1;
  const top = max * 1.15;
  const x = (t) => L + (t - from) / (to - from) * (W - L - R);
  const y = (v) => T + (1 - v / top) * (H - T - B);
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`); svg.setAttribute('class', 'chart'); svg.setAttribute('role', 'img');
  const add = (tag, attrs, text) => { const n = document.createElementNS('http://www.w3.org/2000/svg', tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); if (text) n.textContent = text; svg.append(n); return n; };
  for (const f of [0, 0.5, 1]) {
    const v = top * f;
    add('line', { x1: L, x2: W - R, y1: y(v), y2: y(v), class: 'grid' });
    add('text', { x: L - 4, y: y(v) + 3, class: 'axis', 'text-anchor': 'end' }, fmt(v));
  }
  for (const f of [0, 0.5, 1]) {
    const t = from + (to - from) * f;
    add('text', { x: x(t), y: H - 4, class: 'axis', 'text-anchor': f === 0 ? 'start' : f === 1 ? 'end' : 'middle' }, new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
  }
  if (pts.length) {
    // break the line where samples are missing (dashboard was down) instead of drawing across the gap
    let d = '', prev = null;
    for (const p of pts) { d += `${prev && p.t - prev > 150000 ? 'M' : prev ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p[key]).toFixed(1)} `; prev = p.t; }
    add('path', { d, fill: 'none', stroke: color, 'stroke-width': 1.6 });
    const pk = pts.reduce((a, b) => (b[key] > a[key] ? b : a));
    add('circle', { cx: x(pk.t), cy: y(pk[key]), r: 3, fill: color });
    const t = add('title', {}, ''); t.textContent = `Peak ${fmt(pk[key])} at ${new Date(pk.t).toLocaleTimeString()}`;
  }
  return { svg, peak: pts.length ? Math.max(...pts.map((p) => p[key])) : null };
}

// How other apps reach this one over a shared docker network (no public domain needed)
function internalCard(box, name) {
  const body = el('div', '', { className: 'hint' });
  box.append(body);
  api(`/api/apps/${name}/internal`).then((d) => {
    body.replaceChildren();
    const row = el('div', '', { className: 'row' }), url = `http://${d.host}:${d.ports[0]}`;
    row.append(el('code', url, { className: 'dsn' }), copyButton(url));
    body.append(row, el('p', d.networks.length
      ? `Reachable from apps on the same network (attached: ${d.networks.join(', ')}). Also available as ${d.container}.`
      : 'Not attached to any custom network yet, so other apps cannot reach it by this name. Attach it on the Networks tab and restart.', { className: 'hint' }));
  }).catch((e) => { body.textContent = `Unavailable: ${e.message}`; });
}

function usageCard(box, name, url = `/api/apps/${name}/usage`, alive = () => currentApp === name) {
  const RANGES = [['1h', 3600e3], ['6h', 6 * 3600e3], ['24h', 24 * 3600e3]];
  let range = RANGES[0];
  const bar = el('div', '', { className: 'row' });
  const body = el('div', '');
  for (const r of RANGES) {
    const b = el('button', r[0], { type: 'button', className: r === range ? 'primary' : '', onclick: () => { range = r; for (const c of bar.children) if (c !== reloadBtn) c.className = c.textContent === r[0] ? 'primary' : ''; draw(); } });
    bar.append(b);
  }
  const reloadBtn = el('button', 'Refresh', { type: 'button', title: 'Reload the graphs only', onclick: async () => { reloadBtn.disabled = true; await load().catch(() => {}); reloadBtn.disabled = false; } });
  bar.append(reloadBtn);
  box.append(bar, body);
  let data = { points: [] };
  const fmtCpu = (v) => `${v.toFixed(v < 10 ? 1 : 0)}%`;
  const draw = () => {
    body.style.minHeight = `${body.offsetHeight}px`;
    body.replaceChildren();
    if (data.error && !data.points.length) { body.append(el('p', `Usage data unavailable: ${data.error}`, { className: 'hint' })); return; }
    if (!data.points.length) { body.append(el('p', 'No samples yet. The dashboard samples every 15 seconds; check back in a minute (the app must be running).', { className: 'hint' })); return; }
    const to = Date.now(), from = to - range[1];
    for (const [title, key, fmt, color] of [['CPU (100% = one core)', 'cpu', fmtCpu, '#2563eb'], ['Memory', 'mem', fmtBytes, '#16a34a']]) {
      const { svg, peak } = usageChart(data.points, from, to, key, fmt, color);
      const h = el('div', '', { className: 'chart-head' });
      h.append(el('strong', title), el('span', peak == null ? 'no data in this range' : `peak ${fmt(peak)}`, { className: 'hint' }));
      body.append(h, svg);
    }
  };
  const load = async () => { data = await api(url); draw(); };
  load().catch(() => {});
  const timer = setInterval(() => {
    if (!box.isConnected || !alive()) return clearInterval(timer);
    if (!document.hidden) load().catch(() => {});
  }, 30000);
}

// Deployment history plus a live build log: follows any deploy the dashboard runs (create, redeploy, deploy now, push webhook) while the page is open
function deploymentsCard(box, name, source, undeployed, refresh) {
  const TRIGGERS = { create: 'Created from GitHub', redeploy: 'Redeploy', rebuild: 'Rebuild', manual: 'Deploy now', push: 'Push (auto deploy)' };
  const head = el('div', '', { className: 'row' });
  const live = el('pre', '', { className: 'log', hidden: true });
  const liveHead = el('p', '', { className: 'hint', hidden: true });
  const list = el('div', '');
  if (source) {
    head.append(el('span', `Source: ${source.repo} (${source.branch})`, { className: 'hint' }),
      el('button', undeployed ? 'Redeploy (retry failed deploy)' : 'Redeploy', { className: 'primary', onclick: guard(async () => {
        await api(`/api/apps/${name}/redeploy?background=1`, { method: 'POST' });
        poll(true);
      }) }));
  }
  box.append(head, liveHead, live, list, el('p', 'Deploys started from this dashboard are recorded. Direct git pushes are not shown here (the apps list still shows when they were deployed).', { className: 'hint' }));

  const openLogs = new Map(); // deploy id -> log text, so polling doesn't collapse logs the user opened
  let rendered = '';
  const render = (history) => {
    const sig = JSON.stringify(history);
    if (sig === rendered) return;
    rendered = sig;
    list.replaceChildren();
    if (!history.length) { list.append(el('p', 'No deployments recorded yet.', { className: 'hint' })); return; }
    const table = el('table', '', { className: 'deploys' });
    for (const h of history) {
      const tr = el('tr', ''), log = el('pre', '', { className: 'log', hidden: true }), btn = el('button', 'View log');
      btn.onclick = guard(async () => {
        if (!log.hidden) { log.hidden = true; btn.textContent = 'View log'; openLogs.delete(h.id); return; }
        log.textContent = await (await fetch(`/api/apps/${name}/deployments/${h.id}/log`)).text() || '(no output recorded)';
        log.hidden = false; btn.textContent = 'Hide log'; openLogs.set(h.id, log.textContent);
      });
      if (openLogs.has(h.id)) { log.textContent = openLogs.get(h.id); log.hidden = false; btn.textContent = 'Hide log'; }
      const status = el('span', h.ok ? 'succeeded' : 'failed', { className: `badge ${h.ok ? 'ok' : 'warn'}` });
      const when = el('td', new Date(h.at).toLocaleString());
      when.append(el('div', TRIGGERS[h.trigger] || h.trigger, { className: 'hint' }));
      const st = el('td', ''); st.append(status);
      const ac = el('td', ''); ac.append(btn);
      tr.append(when, st, el('td', `took ${fmtDuration(h.ms)}`), ac);
      table.append(tr);
      const lr = el('tr', ''), lc = el('td', '', { colSpan: 4 }); lc.append(log); lr.append(lc); table.append(lr);
    }
    list.append(table);
  };

  let runId = 0, since = 0, timer = null, wasRunning = false, startedAt = 0;
  const tick = () => { if (wasRunning) liveHead.textContent = `Deploying for ${fmtDuration(Date.now() - startedAt)}...`; };
  async function poll(fast) {
    clearTimeout(timer);
    if (!live.isConnected || currentApp !== name) return;
    let d;
    try { d = await api(`/api/apps/${name}/deployments?run=${runId}&since=${since}`); } catch { timer = setTimeout(poll, 5000); return; }
    if (d.running) {
      if (d.run !== runId) { runId = d.run; since = 0; live.textContent = ''; }
      const atBottom = live.scrollTop + live.clientHeight >= live.scrollHeight - 20;
      live.textContent += d.text; since = d.next;
      if (atBottom) live.scrollTop = live.scrollHeight;
      live.hidden = liveHead.hidden = false; wasRunning = true; startedAt = d.startedAt;
      tick();
      render(d.history);
      timer = setTimeout(poll, 1500);
      return;
    }
    if (wasRunning) {
      wasRunning = false; runId = 0; since = 0;
      const last = d.history[0];
      liveHead.textContent = last ? `Last deploy ${last.ok ? 'succeeded' : 'failed'} in ${fmtDuration(last.ms)}.` : '';
      refreshStatusSoon();
    }
    render(d.history);
    timer = setTimeout(poll, fast ? 1000 : 5000);
  }
  poll();
}
const refreshStatusSoon = () => setTimeout(() => { if (typeof refreshStatus === 'function') refreshStatus(); }, 500);

const dbBadge = (status) => {
  const ok = /running/i.test(status);
  return el('span', status, { className: `badge ${ok ? 'ok' : 'warn'}` });
};
const copyButton = (text) => el('button', 'Copy', { onclick: async (e) => {
  try { await navigator.clipboard.writeText(text); e.target.textContent = 'Copied'; } catch { e.target.textContent = 'Copy failed'; }
  setTimeout(() => { e.target.textContent = 'Copy'; }, 1500);
} });
const sslOptions = [['require', 'SSL: require'], ['no-verify', 'SSL: no-verify (Node)'], ['disable', 'SSL: disable'], ['none', 'URL unchanged']];

async function showDb(name) {
  const [info, all] = await Promise.all([api(`/api/postgres/${name}`), api('/api/postgres').catch(() => [])]);
  const apps = await api('/api/apps').catch(() => []);
  const me = all.find((d) => d.name === name) || { apps: [] };
  const page = $('page');
  page.replaceChildren(backButton('databases', 'databases'));
  const refresh = () => guard(() => showDb(name))();
  const section = (title) => { const c = el('div', '', { className: 'section' }); c.append(el('h4', title)); page.append(c); return c; };

  const head = el('div', '', { className: 'app-head' }), title = el('div', '', { className: 'app-title' });
  title.append(el('h3', name), dbBadge(info.Status || 'unknown'));
  head.append(title);
  const chips = el('div', '', { className: 'chips' });
  if (!me.apps.length) chips.append(el('span', 'not linked to any app', { className: 'hint' }));
  for (const a of me.apps) {
    const chip = el('span', a, { className: 'chip' });
    chip.append(el('button', '\u00d7', { className: 'chip-x', title: `Unlink ${a}`, onclick: guard(async () => { if (confirm(`Unlink ${name} from ${a}?`)) { await post(`/api/postgres/${name}/unlink`, { app: a }); refresh(); } }) }));
    chips.append(chip);
  }
  head.append(chips);
  page.append(head);

  const tiles = el('div', '', { className: 'tiles' });
  for (const [k, v] of [['Version', info.Version], ['Status', info.Status], ['Exposed ports', info['Exposed ports'] || '-'], ['Internal IP', info['Internal ip']]]) {
    if (!v) continue;
    const t = el('div', '', { className: 'tile' }); t.append(el('span', k, { className: 'hint' }), el('strong', v)); tiles.append(t);
  }
  page.append(tiles);

  let box = section('Connection');
  const dsn = info.Dsn || '';
  if (dsn) {
    const shown = el('code', dsn.replace(/:[^:@/]+@/, ':\u2022\u2022\u2022\u2022\u2022\u2022@'), { className: 'dsn' });
    let visible = false;
    const row = el('div', '', { className: 'row' });
    row.append(shown, el('button', 'Show', { onclick: (e) => { visible = !visible; shown.textContent = visible ? dsn : dsn.replace(/:[^:@/]+@/, ':\u2022\u2022\u2022\u2022\u2022\u2022@'); e.target.textContent = visible ? 'Hide' : 'Show'; } }), copyButton(dsn));
    box.append(row, el('p', 'Linking this database to an app sets DATABASE_URL automatically.', { className: 'hint' }));
  }
  const table = el('table', '');
  for (const [k, v] of Object.entries(info)) {
    if (k === 'Dsn') continue;
    const tr = el('tr', ''); tr.append(el('td', k), el('td', v)); table.append(tr);
  }
  box.append(table);

  box = section('Link to an app');
  const free = apps.filter((a) => !me.apps.includes(a));
  if (!free.length) box.append(el('p', apps.length ? 'Every app is already linked.' : 'No apps yet.', { className: 'hint' }));
  else {
    const sel = el('select', ''), ssl = el('select', '', { title: 'sslmode written to DATABASE_URL: require for Python/Rails/Go, no-verify for Node.js' }), row = el('div', '', { className: 'row' });
    for (const a of free) sel.append(el('option', a, { value: a }));
    for (const [v, l] of sslOptions) ssl.append(el('option', l, { value: v }));
    row.append(sel, ssl, el('button', 'Link', { className: 'primary', onclick: guard(async () => { await post(`/api/postgres/${name}/link`, { app: sel.value, sslmode: ssl.value }); refresh(); }) }));
    box.append(row);
  }

  box = section('Network');
  const port = el('input', '', { placeholder: 'host port (optional)', inputMode: 'numeric' }), nrow = el('div', '', { className: 'row' });
  nrow.append(port,
    el('button', 'Expose', { onclick: guard(async () => { await post(`/api/postgres/${name}/expose`, port.value ? { port: port.value } : {}); refresh(); }) }),
    el('button', 'Unexpose', { onclick: guard(async () => { await post(`/api/postgres/${name}/unexpose`); refresh(); }) }),
    el('button', 'Restart', { onclick: guard(async () => { await post(`/api/postgres/${name}/restart`); refresh(); }) }));
  box.append(nrow, el('p', 'Exposing publishes the database port on the server; make sure your firewall only allows trusted IPs.', { className: 'hint' }));

  box = section('Memory tuning');
  const tune = await api(`/api/postgres/${name}/tuning`).catch(() => null);
  if (tune) {
    const suggest = Math.round(tune.hostMemory * 0.25 / 1048576);
    box.append(el('p', `shared_buffers is the memory PostgreSQL uses to cache data. A common starting point is about 25% of the RAM it can use${tune.hostMemory ? ` (about ${suggest} MB on this ${fmtBytes(tune.hostMemory)} server, less if other apps share it)` : ''}. Leave empty for the default (128MB).`, { className: 'hint' }));
    const trow = el('form', '', { className: 'row' });
    const sb = el('input', '', { placeholder: 'e.g. 512MB or 1GB', value: tune.sharedBuffers, size: 16, 'aria-label': 'shared_buffers' });
    const tstat = el('p', '', { className: 'hint' });
    trow.append(sb, el('button', 'Apply', { className: 'primary', type: 'submit' }));
    trow.onsubmit = guard(async (e) => {
      e.preventDefault();
      if (!confirm('Applying recreates the database container: connections drop for a short time while it restarts (data is kept). Continue?')) return;
      tstat.textContent = 'Applying... this can take a minute.';
      await api(`/api/postgres/${name}/tuning`, { method: 'PUT', body: JSON.stringify({ sharedBuffers: sb.value }) });
      refresh();
    });
    box.append(trow, tstat);
    if (tune.options) box.append(el('p', `Current config options: ${tune.options}`, { className: 'hint' }));
  } else box.append(el('p', 'Tuning is not available for this database.', { className: 'hint' }));

  box = section('Backup & restore');
  const file = el('input', '', { type: 'file' }), brow = el('div', '', { className: 'row' });
  brow.append(el('a', 'Download dump', { href: `/api/postgres/${name}/export`, className: 'btn' }));
  box.append(brow);
  const rrow = el('div', '', { className: 'row' });
  rrow.append(file, el('button', 'Import dump (overwrites data)', { onclick: guard(async () => {
    if (!file.files[0] || !confirm(`Overwrite ${name} with this dump?`)) return;
    const r = await fetch(`/api/postgres/${name}/import`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file.files[0] });
    if (!r.ok) throw new Error((await r.json()).error);
    alert('Import complete');
  }) }));
  box.append(rrow);

  box = section('Logs');
  const logs = el('pre', '', { className: 'log' });
  box.append(el('button', 'Refresh last 100 lines', { onclick: guard(async () => { logs.textContent = await (await fetch(`/api/postgres/${name}/logs?num=100`)).text(); }) }), logs);

  box = section('Danger zone');
  box.classList.add('danger-zone');
  box.append(el('p', 'Destroying a database permanently deletes its data.', { className: 'hint' }),
    el('button', 'Delete database', { onclick: guard(async () => {
      if (!confirm(`Destroy database ${name} and its data?`)) return;
      await api(`/api/postgres/${name}`, { method: 'DELETE' });
      location.hash = 'databases';
    }) }));
}

const loadDbs = guard(async () => {
  const grid = $('dbs'); grid.replaceChildren(loadingNode());
  const [dbs, apps] = await Promise.all([api('/api/postgres'), api('/api/apps')]);
  grid.replaceChildren();
  if (!dbs.length) grid.append(el('p', 'No databases yet. Create one above (needs the dokku-postgres plugin).', { className: 'empty' }));
  for (const db of dbs) {
    const card = el('div', '', { className: 'db-card' });
    const top = el('div', '', { className: 'db-top' });
    top.append(el('strong', db.name, { className: 'db-name' }), dbBadge(db.status));
    card.append(top);
    if (db.version) card.append(el('div', db.version + (db.exposed ? ` \u00b7 exposed on ${db.exposed}` : ''), { className: 'hint' }));
    const chips = el('div', '', { className: 'chips' });
    if (!db.apps.length) chips.append(el('span', 'not linked', { className: 'hint' }));
    for (const a of db.apps) {
      const chip = el('span', a, { className: 'chip' });
      chip.append(el('button', '\u00d7', { className: 'chip-x', title: `Unlink ${a}`, onclick: guard(async () => { if (confirm(`Unlink ${db.name} from ${a}?`)) { await post(`/api/postgres/${db.name}/unlink`, { app: a }); loadDbs(); } }) }));
      chips.append(chip);
    }
    card.append(chips);
    const free = apps.filter((a) => !db.apps.includes(a));
    if (free.length) {
      const sel = el('select', ''), ssl = el('select', '', { title: 'sslmode written to DATABASE_URL: require for Python/Rails/Go, no-verify for Node.js' }), row = el('div', '', { className: 'row' });
      for (const a of free) sel.append(el('option', a, { value: a }));
      for (const [v, l] of sslOptions) ssl.append(el('option', l, { value: v }));
      row.append(sel, ssl, el('button', 'Link', { onclick: guard(async () => { await post(`/api/postgres/${db.name}/link`, { app: sel.value, sslmode: ssl.value }); loadDbs(); }) }));
      card.append(row);
    }
    const foot = el('div', '', { className: 'toolbar' });
    foot.append(el('button', 'Manage', { className: 'primary', onclick: () => { location.hash = `db/${db.name}`; } }),
      el('button', 'Delete', { onclick: guard(async () => { if (confirm(`Destroy database ${db.name} and its data?`)) { await api(`/api/postgres/${db.name}`, { method: 'DELETE' }); loadDbs(); } }) }));
    card.append(foot);
    grid.append(card);
  }
});
$('dbForm').onsubmit = guard(async (e) => { e.preventDefault(); await post('/api/postgres', { name: $('dbName').value }); e.target.reset(); loadDbs(); });

// --- Networks: create docker networks and attach apps to them ---
const loadNetworks = guard(async () => {
  const grid = $('netList'); grid.replaceChildren(loadingNode());
  const [list, apps] = await Promise.all([api('/api/networks'), api('/api/apps')]);
  grid.replaceChildren();
  for (const n of list) {
    const card = el('div', '', { className: 'db-card' }), top = el('div', '', { className: 'db-top' });
    top.append(el('strong', n.name, { className: 'db-name' }));
    if (n.builtin) top.append(el('span', 'built-in', { className: 'badge' }));
    card.append(top);
    if (n.builtin) { grid.append(card); continue; }
    const restart = el('input', '', { type: 'checkbox', checked: true }), chips = el('div', '', { className: 'chips' });
    if (!n.apps.length) chips.append(el('span', 'no apps attached', { className: 'hint' }));
    for (const a of n.apps) {
      const chip = el('span', a, { className: 'chip' });
      chip.append(el('button', '\u00d7', { className: 'chip-x', title: `Detach ${a}`, onclick: guard(async () => { await post(`/api/networks/${n.name}/detach`, { app: a, restart: restart.checked }); loadNetworks(); }) }));
      chips.append(chip);
    }
    card.append(chips);
    const free = apps.filter((a) => !n.apps.includes(a));
    if (free.length) {
      const sel = el('select', ''), row = el('div', '', { className: 'row' });
      for (const a of free) sel.append(el('option', a, { value: a }));
      row.append(sel, el('button', 'Attach', { onclick: guard(async () => { await post(`/api/networks/${n.name}/attach`, { app: sel.value, restart: restart.checked }); loadNetworks(); }) }));
      card.append(row);
    }
    const lbl = el('label', '', { className: 'hint' });
    lbl.append(restart, ' Restart the app to apply');
    card.append(lbl, el('div', '', { className: 'toolbar' }));
    card.lastChild.append(el('button', 'Delete', { onclick: guard(async () => { if (confirm(`Delete network ${n.name}?`)) { await api(`/api/networks/${n.name}`, { method: 'DELETE' }); loadNetworks(); } }) }));
    grid.append(card);
  }
});
$('netForm').onsubmit = guard(async (e) => { e.preventDefault(); await post('/api/networks', { name: $('netName').value }); e.target.reset(); loadNetworks(); });

// --- Redis (dokku-redis): create, link to any app (sets REDIS_URL), expose, restart, logs ---
const loadRedis = guard(async () => {
  const grid = $('redisList'); grid.replaceChildren(loadingNode());
  const [list, apps] = await Promise.all([api('/api/redis').catch((e) => ({ unavailable: e.message })), api('/api/apps')]);
  grid.replaceChildren();
  if (list.unavailable) {
    grid.append(el('p', `Redis is not available: ${list.unavailable}`, { className: 'empty' }), el('pre', 'sudo dokku plugin:install https://github.com/dokku/dokku-redis.git redis'));
    return;
  }
  if (!list.length) grid.append(el('p', 'No Redis instances yet. Create one above.', { className: 'empty' }));
  for (const r of list) {
    const card = el('div', '', { className: 'db-card' }), top = el('div', '', { className: 'db-top' });
    top.append(el('strong', r.name, { className: 'db-name' }), dbBadge(r.status));
    card.append(top);
    if (r.version) card.append(el('div', r.version + (r.exposed ? ` \u00b7 exposed on ${r.exposed}` : ''), { className: 'hint' }));
    card.append(redisChips(r, loadRedis));
    const free = apps.filter((a) => !r.apps.includes(a));
    if (free.length) card.append(redisLinkRow(r.name, free, loadRedis));
    const foot = el('div', '', { className: 'toolbar' });
    foot.append(el('button', 'Manage', { className: 'primary', onclick: () => { location.hash = `redis/${r.name}`; } }),
      el('button', 'Delete', { onclick: guard(async () => { if (confirm(`Destroy Redis ${r.name} and its data?`)) { await api(`/api/redis/${r.name}`, { method: 'DELETE' }); loadRedis(); } }) }));
    card.append(foot);
    grid.append(card);
  }
});
$('redisForm').onsubmit = guard(async (e) => { e.preventDefault(); await post('/api/redis', { name: $('redisName').value }); e.target.reset(); loadRedis(); });
function redisChips(r, reload) {
  const chips = el('div', '', { className: 'chips' });
  if (!r.apps.length) chips.append(el('span', 'not linked', { className: 'hint' }));
  for (const a of r.apps) {
    const chip = el('span', a, { className: 'chip' });
    chip.append(el('button', '\u00d7', { className: 'chip-x', title: `Unlink ${a}`, onclick: guard(async () => { if (confirm(`Unlink ${r.name} from ${a}?`)) { await post(`/api/redis/${r.name}/unlink`, { app: a }); reload(); } }) }));
    chips.append(chip);
  }
  return chips;
}
function redisLinkRow(svc, free, reload) {
  const sel = el('select', ''), row = el('div', '', { className: 'row' });
  for (const a of free) sel.append(el('option', a, { value: a }));
  row.append(sel, el('button', 'Link', { title: 'Sets REDIS_URL on the app and restarts it', onclick: guard(async () => { await post(`/api/redis/${svc}/link`, { app: sel.value }); reload(); }) }));
  return row;
}
async function showRedis(name) {
  const [info, all, apps] = await Promise.all([api(`/api/redis/${name}`), api('/api/redis').catch(() => []), api('/api/apps').catch(() => [])]);
  const me = all.find((d) => d.name === name) || { name, apps: [] };
  const page = $('page');
  page.replaceChildren(backButton('redis', 'Redis'));
  const refresh = () => guard(() => showRedis(name))();
  const section = (title) => { const c = el('div', '', { className: 'section' }); c.append(el('h4', title)); page.append(c); return c; };
  const head = el('div', '', { className: 'app-head' }), title = el('div', '', { className: 'app-title' });
  title.append(el('h3', name), dbBadge(info.Status || 'unknown'));
  head.append(title, redisChips(me, refresh));
  page.append(head);

  let box = section('Connection');
  const dsn = info.Dsn || '', mask = (d) => d.replace(/:[^:@/]+@/, ':\u2022\u2022\u2022\u2022\u2022\u2022@');
  if (dsn) {
    const shown = el('code', mask(dsn), { className: 'dsn' }), row = el('div', '', { className: 'row' });
    let visible = false;
    row.append(shown, el('button', 'Show', { onclick: (e) => { visible = !visible; shown.textContent = visible ? dsn : mask(dsn); e.target.textContent = visible ? 'Hide' : 'Show'; } }), copyButton(dsn));
    box.append(row, el('p', 'Linking this Redis to an app sets REDIS_URL automatically.', { className: 'hint' }));
  }
  const table = el('table', '');
  for (const [k, v] of Object.entries(info)) { if (k === 'Dsn') continue; const tr = el('tr', ''); tr.append(el('td', k), el('td', v)); table.append(tr); }
  box.append(table);

  box = section('Link to an app');
  const free = apps.filter((a) => !me.apps.includes(a));
  box.append(free.length ? redisLinkRow(name, free, refresh) : el('p', apps.length ? 'Every app is already linked.' : 'No apps yet.', { className: 'hint' }));

  box = section('Resource usage');
  usageCard(box, name, `/api/redis/${name}/usage`, () => location.hash === `#redis/${name}`);

  box = section('Actions');
  const port = el('input', '', { placeholder: 'host port (optional)', inputMode: 'numeric' }), arow = el('div', '', { className: 'row' });
  arow.append(port,
    el('button', 'Expose', { onclick: guard(async () => { await post(`/api/redis/${name}/expose`, port.value ? { port: port.value } : {}); refresh(); }) }),
    el('button', 'Unexpose', { onclick: guard(async () => { await post(`/api/redis/${name}/unexpose`); refresh(); }) }),
    el('button', 'Restart', { onclick: guard(async () => { await post(`/api/redis/${name}/restart`); refresh(); }) }));
  box.append(arow, el('p', 'Expose publishes Redis on a host port so it is reachable from outside; make sure a firewall protects it.', { className: 'hint' }));

  box = section('Logs');
  const logs = el('pre', '', { className: 'log' });
  box.append(el('button', 'Refresh last 100 lines', { onclick: guard(async () => { logs.textContent = await (await fetch(`/api/redis/${name}/logs?num=100`)).text(); }) }), logs);

  box = section('Danger zone');
  box.append(el('button', 'Destroy Redis', { onclick: guard(async () => {
    if (!confirm(`Destroy Redis ${name} and all its data?`)) return;
    await api(`/api/redis/${name}`, { method: 'DELETE' });
    location.hash = 'redis';
  }) }));
}

const loadKeys = guard(async () => {
  const ul = $('keys'); ul.replaceChildren(loadingNode('li'));
  const keys = await api('/api/keys');
  ul.replaceChildren();
  if (!keys.length) emptyState(ul, 'No SSH keys registered.');
  for (const k of keys) {
    const li = el('li', '');
    const left = el('span', '');
    left.append(el('span', k.name, { className: 'name' }), el('span', k.fingerprint, { className: 'sub' }));
    li.append(left,
      el('button', 'Remove', { onclick: guard(async () => { await api(`/api/keys/${k.name}`, { method: 'DELETE' }); loadKeys(); }) }));
    ul.append(li);
  }
});

$('appForm').onsubmit = guard(async (e) => { e.preventDefault(); await api('/api/apps', { method: 'POST', body: JSON.stringify({ name: $('appName').value }) }); $('appName').value = ''; loadApps(); });
$('keyForm').onsubmit = guard(async (e) => { e.preventDefault(); await api('/api/keys', { method: 'POST', body: JSON.stringify({ name: $('keyName').value, key: $('keyValue').value }) }); e.target.reset(); loadKeys(); });

let benchTimer;
const TABS = ['apps', 'databases', 'redis', 'networks', 'keys', 'server', 'benchmark'];

async function showNewApp() {
  const box = $('page'); box.replaceChildren(backButton('apps', 'apps'), el('h3', 'Create app from GitHub'));
  const [{ configured, repos }, dbs] = await Promise.all([api('/api/github/repos'), api('/api/postgres').catch(() => null)]);
  if (!configured) {
    box.append(el('p', 'GitHub is not connected. Add a personal access token to the dashboard\'s .env and restart it:'),
      el('pre', 'GITHUB_TOKEN=ghp_xxx'));
    return;
  }
  const form = el('form', '', { className: 'stack' });
  const filter = el('input', '', { placeholder: 'Filter repositories...' });
  const sel = el('select', '', { size: 8, required: true });
  const name = el('input', '', { placeholder: 'app name', required: true, pattern: '[a-z0-9][a-z0-9\\-]*' });
  const branch = el('input', '', { placeholder: 'branch', required: true });
  const submit = el('button', 'Create & deploy', { className: 'primary' });
  const status = el('p', '', { className: 'hint' });
  const byName = new Map(repos.map((r) => [r.full_name, r]));

  const render = () => {
    sel.replaceChildren();
    const q = filter.value.toLowerCase();
    for (const r of repos.filter((x) => x.full_name.toLowerCase().includes(q))) {
      sel.append(el('option', `${r.full_name}${r.private ? ' (private)' : ''}`, { value: r.full_name }));
    }
  };
  filter.oninput = render; render();
  sel.onchange = () => {
    const r = byName.get(sel.value);
    if (!r) return;
    name.value = r.full_name.split('/')[1].toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
    branch.value = r.default_branch;
  };

  const dbSel = el('select', '');
  dbSel.append(el('option', 'No database', { value: '' }), el('option', 'Create a new Postgres database (<app>-db) and link it', { value: 'new' }));
  for (const d of dbs || []) dbSel.append(el('option', `Link existing database: ${d.name}`, { value: d.name }));
  const dbLabel = el('label', '', { className: 'hint' });
  dbLabel.append('Database ', dbs ? '' : '(needs the dokku-postgres plugin) ', dbSel);
  dbSel.disabled = !dbs;
  const auto = el('input', '', { type: 'checkbox', checked: true });
  const autoLabel = el('label', '', { className: 'hint' });
  autoLabel.append(auto, ' Auto deploy on every push to this branch');
  const domain = el('input', '', { placeholder: 'domain (optional), e.g. app.example.com' });
  const envBox = el('textarea', '', { rows: 6, className: 'bulk', spellcheck: false, placeholder: 'KEY=value lines (optional). Filled from .env.example when the repo has one.' });
  const envHint = el('p', 'Environment variables, set before the first build.', { className: 'hint' });
  let envSeq = 0;
  const loadEnv = async () => {
    if (!sel.value) return;
    const seq = ++envSeq;
    try {
      const ex = await api(`/api/github/env-example?repo=${encodeURIComponent(sel.value)}&branch=${encodeURIComponent(branch.value)}`);
      if (seq !== envSeq) return;
      envBox.value = ex.file ? envFromExample(ex.text, { hasDb: !!dbSel.value }) : '';
      envHint.textContent = ex.file ? `Environment variables, read from ${ex.file}. Secrets (JWT_SECRET, etc.) were generated randomly; review and edit before creating.` : 'Environment variables, set before the first build. No example env file found in this repo.';
    } catch { /* optional prefill */ }
  };
  sel.addEventListener('change', () => setTimeout(loadEnv, 0));
  dbSel.addEventListener('change', () => {
    if (dbSel.value) envBox.value = envBox.value.split('\n').filter((l) => !/^\s*(export\s+)?DATABASE_URL\s*=/.test(l)).join('\n');
  });
  const submitRow = el('div', '', {});
  form.append(filter, sel, name, branch, domain, dbLabel, envHint, envBox, autoLabel, submitRow, status);
  submitRow.append(submit);
  form.onsubmit = guard(async (e) => {
    e.preventDefault();
    if (!sel.value) throw new Error('Select a repository');
    status.textContent = 'Creating the app and building it. This can take several minutes...';
    const log = el('pre', '', { className: 'log' });
    box.append(log);
    const done = () => { status.textContent = ''; };
    let result;
    try {
      const r = await fetch('/api/apps/from-github', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repo: sel.value, name: name.value, branch: branch.value, autoDeploy: auto.checked, database: dbSel.value, domain: domain.value, env: envBox.value.trim() ? parseEnvText(envBox.value, true) : {} }),
      });
      if (!r.ok) throw new Error((await r.json()).error || r.statusText);
      const reader = r.body.getReader(), dec = new TextDecoder();
      let text = '';
      for (;;) {
        const { value, done: end } = await reader.read();
        if (end) break;
        text += dec.decode(value, { stream: true });
        const shown = text.split('\n::RESULT::')[0];
        const atBottom = log.scrollTop + log.clientHeight >= log.scrollHeight - 20;
        log.textContent = shown;
        if (atBottom) log.scrollTop = log.scrollHeight;
      }
      const m = text.match(/::RESULT::(.*)\s*$/);
      result = m ? JSON.parse(m[1]) : { ok: false, error: 'Connection lost before the deploy finished' };
    } catch (err) {
      log.remove(); done(); submit.disabled = false;
      throw err;
    }
    done();
    if (!result.ok && result.created) {
      // The app exists now, so creating it again would fail; offer to retry the deploy instead
      const retry = el('button', 'Redeploy', { className: 'primary', onclick: guard(async () => {
        status.textContent = 'Building...';
        const rr = await runRedeploy(result.name, log).catch((err) => ({ ok: false, error: err.message }));
        status.textContent = rr.ok ? `App "${result.name}" deployed.` : `Deploy failed: ${rr.error}`;
        if (rr.ok) { retry.remove(); box.append(el('button', 'Manage app', { className: 'primary', onclick: () => { location.hash = `app/${result.name}`; } })); }
      }) });
      box.append(retry, el('button', 'Manage app', { onclick: () => { location.hash = `app/${result.name}`; } }));
      form.querySelectorAll('input,select,button').forEach((c) => { c.dataset.keepDisabled = '1'; });
    }
    if (!result.ok) { submit.disabled = !!result.created; throw new Error(result.error); }
    status.textContent = `App "${result.name}" created and deployed.`;
    form.querySelectorAll('input,select,button').forEach((c) => { c.dataset.keepDisabled = '1'; });
    box.append(el('button', 'Manage app', { className: 'primary', onclick: () => { location.hash = `app/${result.name}`; } }));
  });
  box.append(form, el('p', 'Dokku clones the repository and builds it (Dockerfile, buildpack, etc.). Private repositories use the server\'s GITHUB_TOKEN.', { className: 'hint' }));
}
function selectTab(name) {
  if (!TABS.includes(name)) name = 'apps';
  for (const t of document.querySelectorAll('.tab')) {
    t.classList.toggle('active', t.dataset.tab === name);
    t.setAttribute('aria-selected', String(t.dataset.tab === name));
  }
  for (const p of document.querySelectorAll('.panel')) p.hidden = p.dataset.panel !== name;
  history.replaceState(null, '', `#${name}`);
  if (name === 'server') loadServer();
  if (name === 'benchmark') loadBenchmark();
}
for (const t of document.querySelectorAll('.tab')) t.onclick = () => selectTab(t.dataset.tab);

const fmtBytes = (n) => n >= 1e12 ? `${(n / 1e12).toFixed(1)} TB` : n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.round(n / 1e6)} MB`;
const fmtUptime = (s) => { const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60); return `${d ? `${d}d ` : ''}${h}h ${m}m`; };
function meter(label, pct, detail) {
  const m = el('div', '', { className: 'meter' });
  const bar = el('div', '', { className: `bar ${pct >= 90 ? 'danger' : pct >= 75 ? 'warn' : ''}` });
  const fill = el('span', ''); fill.style.width = `${Math.min(100, pct)}%`; bar.append(fill);
  m.append(el('div', '', { className: 'meter-head' }), bar);
  m.firstChild.append(el('strong', label), el('span', `${pct.toFixed(0)}% · ${detail}`, { className: 'hint' }));
  return m;
}
let serverTimer = null;
async function loadServerDetails() {
  const box = $('serverDetails');
  if (!box) return;
  const s = await api('/api/server/info');
  box.replaceChildren(el('h4', 'System details'));
  const groups = [
    ['System', [['Hostname', s.hostname], ['OS', s.os], ['Kernel', `${s.kernel} (${s.arch})`], ['CPU', `${s.cpuModel} (${s.cores} cores)`],
      ['Memory', fmtBytes(s.memoryTotal)], ['Swap', s.swap.total ? `${fmtBytes(s.swap.used)} used of ${fmtBytes(s.swap.total)}` : 'none']]],
    ['Software', [['Dokku', s.dokku || 'unknown'], ['Docker', s.docker || 'unknown'], ['Apps', String(s.appCount)], ['Dashboard runtime', `Node ${s.nodeVersion}`]]],
    ['Network', s.network.map((n) => [n.name, n.address])],
    ['Storage', s.disks.map((d) => [d.mount, `${fmtBytes(d.used)} of ${fmtBytes(d.total)} used (${d.device})`])],
  ];
  const grid = el('div', '', { className: 'details' });
  for (const [title, rows] of groups) {
    if (!rows.length) continue;
    const g = el('div', '', { className: 'detail-group' });
    g.append(el('h5', title));
    for (const [k, v] of rows) { const r = el('div', '', { className: 'kv' }); r.append(el('span', k, { className: 'hint' }), el('span', v)); g.append(r); }
    grid.append(g);
  }
  box.append(grid);
  if (s.plugins.length) {
    const chips = el('div', '', { className: 'chips' });
    for (const p of s.plugins) chips.append(el('span', p, { className: 'chip' }));
    box.append(el('h5', 'Dokku plugins'), chips);
  }
}

async function loadServer() {
  loadServerDetails().catch(() => {});
  clearInterval(serverTimer);
  const box = $('serverInfo');
  const render = async () => {
    const s = await api('/api/server/status');
    box.replaceChildren();
    const tiles = el('div', '', { className: 'tiles' });
    for (const [k, v] of [['Host', s.hostname], ['Uptime', fmtUptime(s.uptime)], ['Dokku', s.dokku || 'unknown'], ['Load (1/5/15m)', s.load.map((x) => x.toFixed(2)).join(' / ')]]) {
      const t = el('div', '', { className: 'tile' }); t.append(el('span', k, { className: 'hint' }), el('strong', v)); tiles.append(t);
    }
    box.append(tiles, meter('CPU', s.cpu, `${s.cores} cores`), meter('Memory', s.memory.used / s.memory.total * 100, `${fmtBytes(s.memory.used)} of ${fmtBytes(s.memory.total)}`));
    if (s.disk) box.append(meter('Disk (/)', s.disk.used / s.disk.total * 100, `${fmtBytes(s.disk.used)} of ${fmtBytes(s.disk.total)}`));
    document.querySelector('#server-section .live').textContent = `live, updated ${new Date().toLocaleTimeString()}`;
  };
  try { await render(); } catch (e) { $('err').textContent = e.message; $('err').hidden = false; }
  serverTimer = setInterval(() => {
    if (document.hidden || $('server-section').hidden) return clearInterval(serverTimer);
    render().catch(() => {});
  }, 5000);
}

// Hash routes: #apps | #databases | #keys | #server | #app/<name> | #db/<name> | #new-app
let onPage = false;
function route() {
  const h = location.hash.slice(1);
  const [kind, ...rest] = h.split('/');
  const arg = rest.join('/');
  const page = $('page');
  const view = h === 'new-app' ? showNewApp : kind === 'app' && arg ? () => showApp(arg) : kind === 'db' && arg ? () => showDb(arg) : kind === 'redis' && arg ? () => showRedis(arg) : null;
  $('err').hidden = true;
  if (view) {
    onPage = true;
    $('tabs').hidden = true;
    for (const p of document.querySelectorAll('.panel')) p.hidden = true;
    page.hidden = false;
    page.replaceChildren(loadingNode());
    window.scrollTo(0, 0);
    guard(view)();
    return;
  }
  page.hidden = true;
  $('tabs').hidden = false;
  selectTab(h);
  if (onPage) { onPage = false; loadApps(); loadDbs(); loadRedis(); loadNetworks(); }
}
window.addEventListener('hashchange', route);
route();

loadApps(); loadKeys(); loadDbs(); loadRedis(); loadNetworks();

// --- Benchmark tab ---
const fmtRate = (mbps) => mbps >= 1000 ? `${(mbps / 1024).toFixed(2)} GB/s` : `${mbps.toFixed(0)} MB/s`;
function benchMetrics(r) {
  const n = r.network || {};
  return [
    ['CPU, 1 core (SHA-256)', r.cpuSingle, fmtRate, true],
    [`CPU, ${r.cores} cores`, r.cpuMulti, fmtRate, true],
    ['Memory copy', r.memory, fmtRate, true],
    ['Disk sequential write', r.disk.writeMbps, fmtRate, true],
    ['Disk sequential read', r.disk.readMbps, fmtRate, true],
    ['Disk 4K synced writes', r.disk.writeIops, (v) => `${Math.round(v)} IOPS (${r.disk.writeLatencyMs.toFixed(2)} ms)`, true],
    ['Disk 4K reads', r.disk.readIops, (v) => `${Math.round(v)} IOPS (${r.disk.readLatencyMs.toFixed(2)} ms)`, true],
    ['Network download', n.downMbps, (v) => `${v.toFixed(0)} Mbit/s`, true],
    ['Network latency', n.latencyMs, (v) => `${v.toFixed(0)} ms`, false],
  ];
}
async function loadBenchmark() {
  clearTimeout(benchTimer);
  const out = $('benchOut'), btn = $('benchRun');
  const d = await api('/api/benchmark');
  btn.disabled = !!d.running;
  btn.textContent = d.running ? 'Running...' : 'Run benchmark';
  out.replaceChildren();
  if (d.running) out.append(el('p', `Running: ${d.running.step}... (${Math.round((Date.now() - d.running.startedAt) / 1000)}s)`, { className: 'hint' }));
  if (d.error) out.append(el('p', `Last run failed: ${d.error}`, { className: 'error' }));
  if (!d.history.length) { if (!d.running) out.append(el('p', 'No benchmark has been run yet.', { className: 'hint' })); }
  else {
    const [latest, prev] = d.history;
    const dk = latest.disk || {};
    const readCached = (dk.readDirect === false || dk.read4kDirect === false) && !dk.cachesDropped;
    const writeCached = dk.writeDirect === false || dk.writeIops != null && dk.write4kDirect === false;
    const errs = Object.entries(dk.errors || {}).map(([k, v]) => `${k}: ${v}`).join('; ');
    const notes = [];
    if (readCached) notes.push('Direct reads are not supported here, so read speeds may reflect RAM cache');
    if (writeCached) notes.push('Direct writes are not supported by this dd (e.g. the Rust uutils dd on newer Ubuntu) or filesystem, so writes were flushed with fsync instead, which still measures the disk');
    if (dk.cachesDropped && (dk.readDirect === false || dk.read4kDirect === false)) notes.push('Direct reads are not supported by this dd, so the page cache was dropped before reading to measure the disk');
    if (!readCached && !writeCached && !dk.cachesDropped) notes.push('direct I/O, page cache bypassed');
    out.append(el('p', dk.error ? `Disk test failed: ${dk.error}` : `Disk tested at ${dk.dir}${dk.fs ? ` (${dk.fs})` : ''}: ${notes.join('. ')}.${errs ? ` Failed: ${errs}` : ''}`, { className: 'hint' }));
    const t = el('table', '', { className: 'deploys' });
    t.append(el('thead', '')); t.firstChild.append(Object.assign(el('tr', ''), {}));
    t.firstChild.firstChild.append(el('th', 'Test'), el('th', new Date(latest.at).toLocaleString()), el('th', prev ? `vs ${new Date(prev.at).toLocaleString()}` : ''));
    const body = el('tbody', '');
    const pm = prev ? benchMetrics(prev) : [];
    benchMetrics(latest).forEach(([label, val, fmt, higher], i) => {
      const tr = el('tr', ''); const pv = pm[i] && pm[i][1];
      tr.append(el('td', label), el('td', val == null ? (latest.network && latest.network.error && label.startsWith('Network') ? `unavailable (${latest.network.error})` : 'n/a') : fmt(val)));
      const cmp = el('td', '');
      if (val != null && pv) {
        const pct = (val - pv) / pv * 100;
        const better = higher ? pct >= 0 : pct <= 0;
        if (Math.abs(pct) >= 1) cmp.append(el('span', `${pct > 0 ? '+' : ''}${pct.toFixed(0)}%`, { className: `badge ${better ? 'ok' : 'warn'}` }));
        else cmp.append('same');
      }
      tr.append(cmp); body.append(tr);
    });
    t.append(body); out.append(t);
  }
  if (d.running) benchTimer = setTimeout(() => { if (!$('benchmark-section').hidden) loadBenchmark().catch(() => {}); }, 1500);
}
$('benchRun').onclick = guard(async () => { await post('/api/benchmark'); await loadBenchmark(); });
