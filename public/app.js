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
    box.append(el('button', 'Instructions', { onclick: guard(() => showInstructions(name)) }), ' ',
      el('button', 'Delete', { onclick: guard(async () => { if (confirm(`Destroy ${name}?`)) { await api(`/api/apps/${name}`, { method: 'DELETE' }); loadApps(); } }) }));
    li.append(box); ul.append(li);
  }
});

async function showInstructions(name) {
  const { steps } = await api(`/api/apps/${name}/instructions`);
  const box = $('instructions'); box.replaceChildren(el('h3', `Deploy ${name}`));
  for (const s of steps) box.append(el('p', s.title), el('pre', s.cmd));
}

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
loadApps(); loadKeys();
