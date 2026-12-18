const $ = (id) => document.getElementById(id);
const el = (tag, text, props = {}) => Object.assign(document.createElement(tag), { textContent: text }, props);

async function api(path, opts = {}) {
  const r = await fetch(path, { ...opts, headers: { 'Content-Type': 'application/json' } });
  if (r.status === 204) return null;
  const data = await r.json();
  if (!r.ok) throw new Error(data.error || r.statusText);
  return data;
}
const guard = (fn) => async (...a) => { $('err').textContent = ''; try { await fn(...a); } catch (e) { $('err').textContent = e.message; } };

const loadApps = guard(async () => {
  const ul = $('apps'); ul.replaceChildren();
  for (const name of await api('/api/apps')) {
    const li = el('li', '');
    li.append(el('span', name));
    const box = el('span', '');
    box.append(el('button', 'Manage', { onclick: guard(() => showApp(name)) }),
      el('button', 'Delete', { onclick: guard(async () => { if (confirm(`Destroy ${name}?`)) { await api(`/api/apps/${name}`, { method: 'DELETE' }); $('detail').replaceChildren(); loadApps(); loadDbs(); } }) }));
    li.append(box); ul.append(li);
  }
});

const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body || {}) });

async function showApp(name) {
  const [info, config, { steps }] = await Promise.all([
    api(`/api/apps/${name}/info`), api(`/api/apps/${name}/config`), api(`/api/apps/${name}/instructions`)]);
  const box = $('detail'); box.replaceChildren(el('h3', `App: ${name}`));
  const refresh = () => guard(() => showApp(name))();

  box.append(el('p', `Status: ${info.report.Running === 'true' ? 'running' : 'not running'}${info.report.Deployed === 'false' ? ' (not deployed yet)' : ''}`));
  if (info.urls.length) box.append(el('p', `URLs: ${info.urls.join(', ')}`));
  for (const a of ['restart', 'start', 'stop', 'rebuild']) {
    box.append(el('button', a, { onclick: guard(async () => { await post(`/api/apps/${name}/${a}`); refresh(); }) }));
  }

  box.append(el('h4', 'Environment variables'));
  const table = el('table', '');
  for (const [k, v] of Object.entries(config)) {
    const tr = el('tr', ''), kc = el('td', k), vc = el('td', v), ac = el('td', '');
    ac.append(el('button', 'Unset', { onclick: guard(async () => { await api(`/api/apps/${name}/config/${k}`, { method: 'DELETE' }); refresh(); }) }));
    tr.append(kc, vc, ac); table.append(tr);
  }
  box.append(table);
  const form = el('form', ''), ki = el('input', '', { placeholder: 'KEY', required: true }), vi = el('input', '', { placeholder: 'value' });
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
  for (const db of dbs) {
    const li = el('li', '');
    const left = el('span', `${db.name} — linked: ${db.apps.join(', ') || 'none'}`);
    const right = el('span', '');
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
  for (const k of await api('/api/keys')) {
    const li = el('li', '');
    li.append(el('span', `${k.name} ${k.fingerprint}`),
      el('button', 'Remove', { onclick: guard(async () => { await api(`/api/keys/${k.name}`, { method: 'DELETE' }); loadKeys(); }) }));
    ul.append(li);
  }
});

$('appForm').onsubmit = guard(async (e) => { e.preventDefault(); await api('/api/apps', { method: 'POST', body: JSON.stringify({ name: $('appName').value }) }); $('appName').value = ''; loadApps(); });
$('keyForm').onsubmit = guard(async (e) => { e.preventDefault(); await api('/api/keys', { method: 'POST', body: JSON.stringify({ name: $('keyName').value, key: $('keyValue').value }) }); e.target.reset(); loadKeys(); });
loadApps(); loadKeys(); loadDbs();
