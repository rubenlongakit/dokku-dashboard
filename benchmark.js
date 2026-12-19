// Server benchmarks. CPU and memory run in worker threads so the dashboard stays responsive; disk uses dd.
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const SECONDS = 2;
const MB = 1024 * 1024;

const tasks = {
  // SHA-256 throughput on one core
  cpu() {
    const buf = crypto.randomBytes(64 * 1024);
    const end = Date.now() + SECONDS * 1000;
    let bytes = 0;
    while (Date.now() < end) { crypto.createHash('sha256').update(buf).digest(); bytes += buf.length; }
    return { mbps: bytes / MB / SECONDS };
  },
  // Memory copy bandwidth
  memory() {
    const a = Buffer.alloc(64 * MB, 1), b = Buffer.alloc(64 * MB);
    const end = Date.now() + SECONDS * 1000;
    const t0 = process.hrtime.bigint();
    let bytes = 0;
    while (Date.now() < end) { a.copy(b); bytes += a.length; }
    const sec = Number(process.hrtime.bigint() - t0) / 1e9;
    return { mbps: bytes / MB / sec };
  },
};

if (!isMainThread) {
  parentPort.postMessage(tasks[workerData.task](workerData));
} else {
  module.exports.runTask = (task, extra = {}) => new Promise((resolve, reject) => {
    const w = new Worker(__filename, { workerData: { task, ...extra } });
    w.once('message', resolve); w.once('error', reject);
  });
}


const sh = (cmd, args, timeout = 120000) => new Promise((resolve, reject) =>
  execFile(cmd, args, { timeout }, (e, out, err) => (e ? reject(new Error((err || e.message).trim().split('\n').pop())) : resolve(out))));
const timed = async (fn) => { const t = process.hrtime.bigint(); await fn(); return Number(process.hrtime.bigint() - t) / 1e9; };

// Disk speed with dd. O_DIRECT bypasses the page cache so reads are real disk reads, not RAM;
// filesystems without it (tmpfs, some overlays) fall back to cached I/O and the result is flagged.
async function disk(dir) {
  const file = path.join(dir, `.bench-${process.pid}-${Date.now()}.tmp`);
  const out = { dir };
  try { out.fs = (await sh('df', ['-PT', dir])).trim().split('\n')[1].split(/\s+/).slice(0, 2).join(' on '); } catch {}
  const SIZE = 512, N = 400;
  const dd = (args) => sh('dd', ['status=none', ...args]);
  const small = `${file}.small`;
  // Each test tries direct I/O first and falls back to cached I/O on its own, so one
  // unsupported flag does not fail the rest. A failing test records its error instead.
  // Without direct reads, dropping the page cache (needs root) still makes the read hit the disk
  const dropCaches = async () => { try { await sh('sync', []); fs.writeFileSync('/proc/sys/vm/drop_caches', '3'); out.cachesDropped = true; return true; } catch { return false; } };
  const attempt = async (key, direct, buffered, isRead) => {
    try { return { sec: await timed(() => dd(direct)), direct: true }; } catch (e1) {
      if (isRead) await dropCaches();
      try { return { sec: await timed(() => dd(buffered)), direct: false }; } catch (e2) { out.errors = { ...out.errors, [key]: e2.message }; return null; }
    }
  };
  try {
    const seq = (f) => ['if=/dev/zero', `of=${file}`, 'bs=1M', `count=${SIZE}`, ...f, 'conv=fsync'];
    const w = await attempt('write', seq(['oflag=direct']), seq([]));
    if (w) { out.writeMbps = SIZE / w.sec; out.writeDirect = w.direct; }
    if (w) {
      const rd = (f) => [`if=${file}`, 'of=/dev/null', 'bs=1M', ...f];
      const r = await attempt('read', rd(['iflag=direct']), rd([]), true);
      if (r) { out.readMbps = SIZE / r.sec; out.readDirect = r.direct; }
    }
    const sw = (f) => ['if=/dev/zero', `of=${small}`, 'bs=4k', `count=${N}`, f];
    const ws = await attempt('write4k', sw('oflag=direct,dsync'), sw('oflag=dsync'));
    if (ws) { out.writeIops = N / ws.sec; out.writeLatencyMs = ws.sec / N * 1000; out.write4kDirect = ws.direct; }
    if (ws) {
      const sr = (f) => [`if=${small}`, 'of=/dev/null', 'bs=4k', ...f];
      const rs = await attempt('read4k', sr(['iflag=direct']), sr([]), true);
      if (rs) { out.readIops = N / rs.sec; out.readLatencyMs = rs.sec / N * 1000; out.read4kDirect = rs.direct; }
    }
    if (out.errors && out.writeMbps == null && out.writeIops == null) out.error = Object.values(out.errors)[0];
  } finally { fs.rmSync(file, { force: true }); fs.rmSync(small, { force: true }); }
  return out;
}

async function network() {
  const out = {};
  const get = async (url, bytesOnly) => {
    const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 20000);
    try { const r = await fetch(url, { signal: ctl.signal }); if (!r.ok) throw new Error(`HTTP ${r.status}`); return bytesOnly ? (await r.arrayBuffer()).byteLength : 0; } finally { clearTimeout(timer); }
  };
  try {
    const lat = [];
    for (let i = 0; i < 5; i++) { const t = process.hrtime.bigint(); await get('https://speed.cloudflare.com/__down?bytes=0'); lat.push(Number(process.hrtime.bigint() - t) / 1e6); }
    out.latencyMs = Math.min(...lat);
    const t = process.hrtime.bigint();
    const n = await get('https://speed.cloudflare.com/__down?bytes=25000000', true);
    out.downMbps = n * 8 / 1e6 / (Number(process.hrtime.bigint() - t) / 1e9);
  } catch (e) { out.error = e.name === 'AbortError' ? 'timed out' : e.message; }
  return out;
}

// Runs every test one after another and reports progress through onStep
async function runAll(dir, onStep) {
  const cores = os.cpus().length;
  const r = { at: Date.now(), cores };
  onStep('CPU (1 core)'); r.cpuSingle = (await module.exports.runTask('cpu')).mbps;
  onStep(`CPU (${cores} cores)`);
  r.cpuMulti = (await Promise.all(Array.from({ length: cores }, () => module.exports.runTask('cpu')))).reduce((s, x) => s + x.mbps, 0);
  onStep('Memory'); r.memory = (await module.exports.runTask('memory')).mbps;
  onStep('Disk'); r.disk = await disk(dir);
  onStep('Network'); r.network = await network();
  return r;
}
module.exports.runAll = runAll;
