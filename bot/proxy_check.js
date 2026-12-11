// node proxy_check.js <proxy-list.txt> [--conc 4] [--out .proxy_ok.txt] [--keep]
//
// Verifies a proxy list you already have (bought / residential / freshly harvested)
// against the only test that matters: can it carry a Steam CM login *and* answer a
// Dota GC MatchDetails with a replay salt? Website-only proxies pass a plain HTTP
// check and then fail here, which is why the old runs went silent.
//
// Input lines: host:port, host:port:user:pass, or a full http:// URL.
// A working proxy is appended to the out file the moment it is proven, so a crash
// or Ctrl-C does not lose results. With --keep the source file is rewritten to hold
// only the working entries.
//
// Tokens: audit-clean entries from .refresh_tokens (falls back to all of them).
'use strict';

const fs = require('fs');
const path = require('path');
const net = require('net');
const { DotaGC } = require('./gc');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
process.on('uncaughtException', (err) => console.error('[check] uncaught:', err?.message || err));
process.on('unhandledRejection', (err) => console.error('[check] rejection:', err?.message || err));

function arg(name, d) {
  const i = process.argv.indexOf(name);
  return i > 0 ? Number(process.argv[i + 1]) : d;
}
function stringArg(name, d) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : d;
}
function flag(name) {
  return process.argv.includes(name);
}

const CM_HOST = 'cm0.steampowered.com';

function hostPort(line) {
  if (line.includes('://')) {
    const u = new URL(line);
    return { host: u.hostname, port: Number(u.port || 80) };
  }
  const [host, port] = line.split(':');
  return { host, port: Number(port) };
}

function credentials(line) {
  const parts = line.includes('://') ? null : line.split(':');
  if (parts && parts[2]) return Buffer.from(`${parts[2]}:${parts[3] || ''}`).toString('base64');
  if (line.includes('://')) {
    const u = new URL(line);
    if (u.username) return Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64');
  }
  return null;
}

function proxyUrl(line) {
  if (line.includes('://')) return line;
  const [host, port, user, pass] = line.split(':');
  return user
    ? `http://${encodeURIComponent(user)}:${encodeURIComponent(pass || '')}@${host}:${port}`
    : `http://${host}:${port}`;
}

function canConnect(line) {
  const { host, port } = hostPort(line);
  if (!host || !Number.isFinite(port)) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    const sock = net.connect({ host, port });
    const done = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), 6000);
    sock.once('connect', () => {
      // The proxies that matter here are authenticated; a CONNECT without the header
      // comes back 407 and would mark a perfectly good proxy dead.
      const auth = credentials(line);
      sock.write(
        `CONNECT ${CM_HOST}:443 HTTP/1.1\r\nHost: ${CM_HOST}:443\r\nProxy-Connection: keep-alive\r\n` +
        (auth ? `Proxy-Authorization: Basic ${auth}\r\n` : '') + '\r\n',
      );
    });
    sock.on('data', (buf) => {
      if (/^HTTP\/1\.[01] 200/.test(buf.toString('latin1'))) done(true);
    });
    sock.once('error', () => done(false));
    sock.once('close', () => done(false));
  });
}

async function gcTest(line, token, matchId) {
  const gc = new DotaGC(proxyUrl(line), 'check', { verbose: false });
  try {
    await Promise.race([
      gc.connect(token),
      new Promise((_, rej) => setTimeout(() => rej(new Error('connect timeout')), 20000)),
    ]);
  } catch {
    gc.close();
    return false;
  }
  const msg = await gc.matchDetails(matchId, 8000);
  gc.close();
  return Boolean(msg && Number(msg.result) === 1 && msg.match?.replay_salt);
}

function tokens() {
  const file = path.join(__dirname, '.refresh_tokens');
  if (!fs.existsSync(file)) throw new Error('missing .refresh_tokens; run login_many.js first');
  const all = fs.readFileSync(file, 'utf8').split(/\s+/).filter(Boolean);
  const audit = path.join(__dirname, '_token_audit.jsonl');
  if (!fs.existsSync(audit)) return all;
  const bad = new Set();
  for (const line of fs.readFileSync(audit, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (row.status !== 'good') bad.add(row.index);
    } catch {}
  }
  const good = all.filter((_, i) => !bad.has(i));
  return good.length ? good : all;
}

function matchIds() {
  for (const name of ['_stress_ids.txt', '_burst_ids.txt', '_probe_ids.txt']) {
    const file = path.join(__dirname, name);
    if (fs.existsSync(file)) {
      const ids = fs.readFileSync(file, 'utf8').split(/\s+/).filter(Boolean);
      if (ids.length) return ids;
    }
  }
  throw new Error('need bot/_stress_ids.txt (or _burst_ids.txt / _probe_ids.txt) with match ids');
}

async function pool(items, conc, fn) {
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(conc, items.length) }, async () => {
      while (true) {
        const k = cursor++;
        if (k >= items.length) return;
        await fn(items[k], k);
      }
    }),
  );
}

(async () => {
  const listFile = process.argv[2];
  if (!listFile) throw new Error('usage: node proxy_check.js <proxy-list.txt> [--conc 4] [--out .proxy_ok.txt]');
  const conc = Math.max(1, arg('--conc', 4));
  const outFile = stringArg('--out', '.proxy_ok.txt');

  const lines = [...new Set(
    fs.readFileSync(listFile, 'utf8')
      .split(/\s+/)
      .map((s) => s.trim())
      .filter((s) => s && (s.includes('://') || /^\d{1,3}(\.\d{1,3}){3}:\d+/.test(s))),
  )];
  const good = tokens();
  const ids = matchIds();
  console.log(`[check] ${lines.length} proxies, ${good.length} good tokens, ${ids.length} match ids, conc ${conc}`);

  let done = 0;
  let alive = 0;
  let hits = 0;
  const working = [];
  fs.writeFileSync(outFile, '', 'utf8');

  await pool(lines, conc, async (line, k) => {
    done++;
    // Cheap gate first: 6 s socket test beats a 28 s login per dead proxy.
    const reachable = await canConnect(line);
    if (reachable) {
      alive++;
      const ok = await gcTest(line, good[k % good.length], ids[k % ids.length]).catch(() => false);
      if (ok) {
        hits++;
        working.push(line);
        fs.appendFileSync(outFile, line + '\n', 'utf8');
        console.log(`[check] OK ${line} (${hits} working)`);
      }
    }
    if (done % 25 === 0) console.log(`[check] ${done}/${lines.length}, ${alive} reached Steam, ${hits} carry the GC`);
    await sleep(80);
  });

  console.log(
    `[check] done: ${hits}/${lines.length} usable ` +
    `(${alive} passed CONNECT, ${hits} answered MatchDetails) -> ${outFile}`,
  );
  if (flag('--keep') && working.length) {
    fs.writeFileSync(listFile, working.join('\n') + '\n', 'utf8');
    console.log(`[check] rewrote ${listFile} with ${working.length} working proxies`);
  }
  process.exit(0);
})().catch((err) => {
  console.error('[check]', err.stack || err.message);
  process.exit(1);
});
