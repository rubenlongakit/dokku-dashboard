const $ = (id) => document.getElementById(id);
const DANGER = /^(delete|unset|remove|unlink|unexpose|stop)/i;
const el = (tag, text, props = {}) => {
  const node = Object.assign(document.createElement(tag), { textContent: text }, props);
  if (tag === 'button' && DANGER.test(text)) node.classList.add('danger');
  return node;
};
const emptyState = (ul, text) => ul.append(el('li', text, { className: 'empty' }));

async function api(path, opts = {}) {
  const r = await fetch(path, { ...opts, headers: { 'Content-Type': 'application/json' } });
  if (r.status === 204) return null;
  const data = await r.json();
  if (!r.ok) throw new Error(data.error || r.statusText);
  return data;
}
const guard = (fn) => async (...a) => {
  const err = $('err'); err.hidden = true;
  try { await fn(...a); } catch (e) { err.textContent = e.message; err.hidden = false; }
};

const loadApps = guard(async () => {
  const ul = $('apps'); ul.replaceChildren();
  const names = await api('/api/apps');
  if (!names.length) emptyState(ul, 'No apps yet. Create one above.');
  for (const name of names) {
    const li = el('li', '');
    li.append(el('span', name, { className: 'name' }));
    const box = el('span', '', { className: 'actions' });
    box.append(el('button', 'Manage', { onclick: guard(() => showApp(name)) }),
      el('button', 'Delete', { onclick: guard(async () => { if (confirm(`Destroy ${name}?`)) { await api(`/api/apps/${name}`, { method: 'DELETE' }); $('detail').replaceChildren(); loadApps(); loadDbs(); } }) }));
    li.append(box); ul.append(li);
  }
});

const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body || {}) });

async function showApp(name) {
  const [info, config, { steps }, domains, le] = await Promise.all([
    api(`/api/apps/${name}/info`), api(`/api/apps/${name}/config`), api(`/api/apps/${name}/instructions`),
    api(`/api/apps/${name}/domains`), api(`/api/apps/${name}/letsencrypt`).catch((e) => ({ unavailable: e.message }))]);
  const box = $('detail'); box.replaceChildren(el('h3', `App: ${name}`));
  const refresh = () => guard(() => showApp(name))();

  const running = info.report.Running === 'true';
  const status = el('p', '');
  status.append('Status: ', el('span', running ? 'running' : 'not running', { className: `badge ${running ? 'ok' : 'warn'}` }),
    info.report.Deployed === 'false' ? ' (not deployed yet)' : '');
  box.append(status);
  if (info.urls.length) box.append(el('p', `URLs: ${info.urls.join(', ')}`));
  const ctl = el('div', '', { className: 'row' });
  box.append(ctl);
  for (const a of ['restart', 'start', 'stop', 'rebuild']) {
    ctl.append(el('button', a, { onclick: guard(async () => { await post(`/api/apps/${name}/${a}`); refresh(); }) }));
  }

  box.append(el('h4', 'Domains'));
  const dtable = el('table', '');
  for (const d of domains) {
    const tr = el('tr', ''), ac = el('td', '');
    ac.append(el('button', 'Remove', { onclick: guard(async () => { await api(`/api/apps/${name}/domains/${d}`, { method: 'DELETE' }); refresh(); }) }));
    tr.append(el('td', d), ac); dtable.append(tr);
  }
  box.append(dtable);
  const dform = el('form', '', { className: 'row' }), di = el('input', '', { placeholder: 'app.example.com', required: true });
  dform.append(di, el('button', 'Add domain'));
  dform.onsubmit = guard(async (e) => { e.preventDefault(); await post(`/api/apps/${name}/domains`, { domain: di.value }); refresh(); });
  box.append(dform, el('p', 'Point the domain\'s DNS A record at this server before enabling HTTPS.', { className: 'hint' }));

  box.append(el('h4', 'HTTPS (Let\'s Encrypt)'));
  if (le.unavailable) {
    box.append(el('p', `Let's Encrypt is not available: ${le.unavailable}`, { className: 'hint' }),
      el('pre', 'sudo dokku plugin:install https://github.com/dokku/dokku-letsencrypt.git'));
  } else {
    const hs = el('p', '');
    hs.append('Certificate: ', el('span', le.enabled ? 'active' : 'not enabled', { className: `badge ${le.enabled ? 'ok' : 'warn'}` }),
      le.enabled && le.expires ? ` expires ${le.expires}${le.remaining ? ` (${le.remaining})` : ''}` : '');
    const hrow = el('div', '', { className: 'row' });
    hrow.append(el('button', le.enabled ? 'Renew certificate' : 'Enable HTTPS', { className: 'primary', onclick: guard(async () => { await post(`/api/apps/${name}/letsencrypt/enable`); refresh(); }) }));
    if (le.enabled) hrow.append(el('button', 'Disable HTTPS', { onclick: guard(async () => { if (confirm(`Disable HTTPS for ${name}?`)) { await post(`/api/apps/${name}/letsencrypt/disable`); refresh(); } }) }));
    box.append(hs, hrow);
    const eform = el('form', '', { className: 'row' }), ei = el('input', '', { type: 'email', placeholder: 'account email (global)', required: true });
    eform.append(ei, el('button', 'Set email'), el('button', 'Enable auto-renew', { type: 'button', onclick: guard(async () => { await post('/api/letsencrypt/auto-renew'); alert('Auto-renew cron job enabled'); }) }));
    eform.onsubmit = guard(async (e) => { e.preventDefault(); await api('/api/letsencrypt/email', { method: 'PUT', body: JSON.stringify({ email: ei.value }) }); alert('Email saved'); });
    box.append(eform, el('p', 'Set the email once before the first certificate. Ports 80 and 443 must be reachable from the internet.', { className: 'hint' }));
  }

  box.append(el('h4', 'Environment variables'));
  const table = el('table', '');
  for (const [k, v] of Object.entries(config)) {
    const tr = el('tr', ''), kc = el('td', k), vc = el('td', v), ac = el('td', '');
    ac.append(el('button', 'Unset', { onclick: guard(async () => { await api(`/api/apps/${name}/config/${k}`, { method: 'DELETE' }); refresh(); }) }));
    tr.append(kc, vc, ac); table.append(tr);
  }
  box.append(table);
  const form = el('form', '', { className: 'row' }), ki = el('input', '', { placeholder: 'KEY', required: true }), vi = el('input', '', { placeholder: 'value' });
  form.append(ki, vi, el('button', 'Set variable'));
  form.onsubmit = guard(async (e) => { e.preventDefault(); await api(`/api/apps/${name}/config`, { method: 'PUT', body: JSON.stringify({ key: ki.value, value: vi.value }) }); refresh(); });
  box.append(form);

  box.append(el('h4', 'Logs'));
  const logs = el('pre', '');
  box.append(el('button', 'Load last 100 lines', { onclick: guard(async () => { logs.textContent = await (await fetch(`/api/apps/${name}/logs?num=100`)).text(); }) }), logs);

  box.append(el('h4', 'Deploy instructions'));
  for (const s of steps) box.append(el('p', s.title), el('pre', s.cmd));
}

async function showDb(name) {
  const info = await api(`/api/postgres/${name}`);
  const box = $('dbDetail'); box.replaceChildren(el('h3', `Database: ${name}`));
  const refresh = () => guard(() => showDb(name))();
  const table = el('table', '');
  for (const [k, v] of Object.entries(info)) { const tr = el('tr', ''); tr.append(el('td', k), el('td', v)); table.append(tr); }
  box.append(table);

  box.append(el('button', 'Restart', { onclick: guard(async () => { await post(`/api/postgres/${name}/restart`); refresh(); }) }));
  const port = el('input', '', { placeholder: 'host port (optional)', style: 'width:12rem' });
  box.append(port,
    el('button', 'Expose', { onclick: guard(async () => { await post(`/api/postgres/${name}/expose`, port.value ? { port: port.value } : {}); refresh(); }) }),
    el('button', 'Unexpose', { onclick: guard(async () => { await post(`/api/postgres/${name}/unexpose`); refresh(); }) }));
  box.append(el('p', 'Exposing publishes the database port on the server; make sure your firewall only allows trusted IPs.'));

  box.append(el('h4', 'Backup'), el('a', 'Download dump', { href: `/api/postgres/${name}/export` }));
  const file = el('input', '', { type: 'file' });
  box.append(el('h4', 'Restore'), file, el('button', 'Import dump (overwrites data)', { onclick: guard(async () => {
    if (!file.files[0] || !confirm(`Overwrite ${name} with this dump?`)) return;
    const r = await fetch(`/api/postgres/${name}/import`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file.files[0] });
    if (!r.ok) throw new Error((await r.json()).error);
    alert('Import complete');
  }) }));

  const logs = el('pre', '');
  box.append(el('h4', 'Logs'), el('button', 'Load last 100 lines', { onclick: guard(async () => { logs.textContent = await (await fetch(`/api/postgres/${name}/logs?num=100`)).text(); }) }), logs);
}

const loadDbs = guard(async () => {
  const [dbs, apps] = await Promise.all([api('/api/postgres'), api('/api/apps')]);
  const ul = $('dbs'); ul.replaceChildren();
  if (!dbs.length) emptyState(ul, 'No databases yet. Create one above (needs the dokku-postgres plugin).');
  for (const db of dbs) {
    const li = el('li', '');
    const left = el('span', '');
    left.append(el('span', db.name, { className: 'name' }), el('span', `linked: ${db.apps.join(', ') || 'none'}`, { className: 'sub' }));
    const right = el('span', '', { className: 'actions' });
    const sel = el('select', '');
    for (const a of apps) sel.append(el('option', a, { value: a }));
    right.append(sel,
      el('button', 'Link', { onclick: guard(async () => { await post(`/api/postgres/${db.name}/link`, { app: sel.value }); loadDbs(); }) }),
      el('button', 'Unlink', { onclick: guard(async () => { await post(`/api/postgres/${db.name}/unlink`, { app: sel.value }); loadDbs(); }) }),
      el('button', 'Manage', { onclick: guard(() => showDb(db.name)) }),
      el('button', 'Delete', { onclick: guard(async () => { if (confirm(`Destroy database ${db.name} and its data?`)) { await api(`/api/postgres/${db.name}`, { method: 'DELETE' }); loadDbs(); } }) }));
    li.append(left, right); ul.append(li);
  }
});
$('dbForm').onsubmit = guard(async (e) => { e.preventDefault(); await post('/api/postgres', { name: $('dbName').value }); e.target.reset(); loadDbs(); });

const loadKeys = guard(async () => {
  const ul = $('keys'); ul.replaceChildren();
  const keys = await api('/api/keys');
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
const loadUpdate = guard(async () => {
  const box = $('updateInfo'); box.replaceChildren(el('p', 'Checking...', { className: 'hint' }));
  const s = await api('/api/update/status');
  box.replaceChildren(el('p', `Current: ${s.current} on ${s.branch}`));
  if (s.error) box.append(el('p', s.error, { className: 'hint' }));
  const badge = el('p', '');
  badge.append(el('span', s.behind ? `${s.behind} new commit${s.behind > 1 ? 's' : ''} available` : 'Up to date', { className: `badge ${s.behind ? 'warn' : 'ok'}` }));
  box.append(badge);
  if (s.incoming.length) box.append(el('pre', s.incoming.join('\n')));
  box.append(el('button', 'Pull latest', { className: 'primary', onclick: guard(async () => {
    const r = await post('/api/update/pull');
    const out = el('pre', [r.output, r.npmOutput].filter(Boolean).join('\n'));
    box.append(out);
    if (r.updated && r.serverChanged) {
      box.append(el('p', 'Server code changed; restart to apply it.', { className: 'hint' }),
        el('button', 'Restart dashboard', { onclick: guard(async () => {
          await post('/api/update/restart');
          box.append(el('p', 'Restarting... the page will reload.', { className: 'hint' }));
          setTimeout(() => location.reload(), 4000);
        }) }));
    } else if (r.updated) {
      box.append(el('p', 'Updated. Reload the page to use the new UI.', { className: 'hint' }));
    }
  }) }));
});
$('checkUpdates').onclick = loadUpdate;

const TABS = ['apps', 'databases', 'keys', 'updates'];
function selectTab(name) {
  if (!TABS.includes(name)) name = 'apps';
  for (const t of document.querySelectorAll('.tab')) {
    t.classList.toggle('active', t.dataset.tab === name);
    t.setAttribute('aria-selected', String(t.dataset.tab === name));
  }
  for (const p of document.querySelectorAll('.panel')) p.hidden = p.dataset.panel !== name;
  history.replaceState(null, '', `#${name}`);
  if (name === 'updates' && !$('updateInfo').hasChildNodes()) loadUpdate();
}
for (const t of document.querySelectorAll('.tab')) t.onclick = () => selectTab(t.dataset.tab);
selectTab(location.hash.slice(1));

loadApps(); loadKeys(); loadDbs();
