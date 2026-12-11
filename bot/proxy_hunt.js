// node proxy_hunt.js [--limit N] [--prefilter-conc 120] [--gc-conc 4]
//   [--sources file] [--out .proxy_hits.txt] [--alive-file .proxy_alive.txt]
//   [--gc-only] [--write]
//
// Pulls free HTTP proxies from public lists, keeps the ones that can CONNECT to
// Steam's CM host, then logs a real account through each and asks the Dota GC for
// one match. Only proxies that return a salt are written out. Slow and noisy, but
// it is the only test that matters: a proxy that works for websites often cannot
// carry a Steam GC session.
'use strict';

const fs = require('fs');
const path = require('path');
const net = require('net');
const { DotaGC } = require('./gc');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Free proxies die mid-handshake constantly; one stray socket error should not end the hunt.
process.on('uncaughtException', (err) => console.error('[hunt] uncaught:', err?.message || err));
process.on('unhandledRejection', (err) => console.error('[hunt] rejection:', err?.message || err));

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

const SOURCES = [
  'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt',
  'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt',
  'https://raw.githubusercontent.com/officialputuid/KangProxy/KangProxy/http/http.txt',
  'https://api.proxyscrape.com/v2/?request=displayproxies&protocol=http&timeout=10000&country=all&ssl=yes&anonymity=all',
  'https://www.proxy-list.download/api/v1/get?type=http',
  'https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/http/data.txt',
];

const CM_HOST = 'cm0.steampowered.com';
const PROXY_RE = /^\d{1,3}(\.\d{1,3}){3}:\d{1,5}$/;

// Raw CONNECT check. This is what a proxy must do for steam-user's CM socket.
function canConnect(proxy) {
  const [host, port] = proxy.split(':');
  return new Promise((resolve) => {
    const sock = net.connect({ host, port: Number(port) });
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), 6000);
    sock.once('connect', () => {
      sock.write(
        `CONNECT ${CM_HOST}:443 HTTP/1.1\r\nHost: ${CM_HOST}:443\r\nProxy-Connection: keep-alive\r\n\r\n`,
      );
    });
    sock.on('data', (buf) => {
      if (/^HTTP\/1\.[01] 200/.test(buf.toString('latin1'))) done(true);
    });
    sock.once('error', () => done(false));
    sock.once('close', () => done(false));
  });
}

async function fetchList(url) {
  try {
    const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (!r.ok) return [];
    const text = await r.text();
    return text.split(/\s+/).filter((s) => PROXY_RE.test(s));
  } catch {
    return [];
  }
}

async function pool(items, conc, fn) {
  const out = new Array(items.length);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(conc, items.length) }, async () => {
      while (true) {
        const k = cursor++;
        if (k >= items.length) return;
        out[k] = await fn(items[k], k);
      }
    }),
  );
  return out;
}

async function gcTest(proxy, token, matchId) {
  const gc = new DotaGC(`http://${proxy}`, 'hunt', { verbose: false });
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

function goodTokens() {
  const tokens = fs.readFileSync(path.join(__dirname, '.refresh_tokens'), 'utf8').split(/\s+/).filter(Boolean);
  const audit = path.join(__dirname, '_token_audit.jsonl');
  const bad = new Set();
  if (fs.existsSync(audit)) {
    for (const line of fs.readFileSync(audit, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line);
        if (r.status !== 'good') bad.add(r.index);
      } catch {}
    }
  }
  return tokens.filter((_, i) => !bad.has(i));
}

let saltIds = [];
function matchIds() {
  const file = path.join(__dirname, '_stress_ids.txt');
  if (fs.existsSync(file)) saltIds = fs.readFileSync(file, 'utf8').split(/\s+/).filter(Boolean);
  return saltIds;
}

(async () => {
  const limit = arg('--limit', 0);
  const preConc = arg('--prefilter-conc', 120);
  const gcConc = arg('--gc-conc', 4);
  const outFile = stringArg('--out', '.proxy_hits.txt');
  const ids = matchIds();
  if (!ids.length) throw new Error('need bot/_stress_ids.txt with some match ids');

  // 1. collect
  const sourcesFile = stringArg('--sources', null);
  let lists;
  if (sourcesFile) {
    lists = [fs.readFileSync(sourcesFile, 'utf8').split(/\s+/).filter((s) => PROXY_RE.test(s))];
  } else {
    lists = await Promise.all(SOURCES.map(fetchList));
  }
  const all = [...new Set(lists.flat().map((s) => s.trim()))];
  for (let i = all.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [all[i], all[j]] = [all[j], all[i]];
  }
  const candidates = limit ? all.slice(0, limit) : all;
  console.log(`[hunt] ${all.length} unique proxies from ${lists.length} lists, testing ${candidates.length}`);

  // 2. CONNECT prefilter. The survivors are cached so a crash or a second GC-only
  // pass does not have to redo 2400 dead sockets.
  const aliveFile = stringArg('--alive-file', '.proxy_alive.txt');
  let alive;
  if (flag('--gc-only') && fs.existsSync(aliveFile)) {
    alive = fs.readFileSync(aliveFile, 'utf8').split(/\s+/).filter((s) => PROXY_RE.test(s));
    console.log(`[hunt] reusing ${alive.length} CONNECT-checked proxies from ${aliveFile}`);
  } else {
    let checked = 0;
    alive = [];
    await pool(candidates, preConc, async (proxy) => {
      const ok = await canConnect(proxy);
      if (ok) alive.push(proxy);
      if (++checked % 200 === 0) console.log(`[hunt] prefiler ${checked}/${candidates.length}, ${alive.length} reach Steam CM`);
    });
    console.log(`[hunt] ${alive.length}/${candidates.length} passed the CONNECT check`);
    if (aliveFile) fs.writeFileSync(aliveFile, alive.join('\n') + (alive.length ? '\n' : ''), 'utf8');
  }

  // 3. real GC test, rotating good tokens
  const tokens = goodTokens();
  if (!tokens.length) throw new Error('no good tokens');
  fs.writeFileSync(outFile, '', 'utf8'); // hits are appended as they are found
  const hits = [];
  let tested = 0;
  await pool(alive, gcConc, async (proxy) => {
    const token = tokens[tested % tokens.length];
    const id = ids[tested % ids.length];
    tested++;
    let ok = false;
    try {
      ok = await gcTest(proxy, token, id);
    } catch {
      ok = false;
    }
    if (ok) {
      hits.push(proxy);
      // Append immediately: the old run crashed on a dead socket and lost its hits.
      fs.appendFileSync(outFile, proxy + '\n', 'utf8');
      console.log(`[hunt] HIT ${proxy} -> salt ok (${hits.length} so far)`);
    }
    if (tested % 20 === 0) console.log(`[hunt] gc ${tested}/${alive.length}, ${hits.length} hits`);
    await sleep(120);
  });

  if (flag('--write') && hits.length) {
    fs.writeFileSync(path.join(__dirname, '.proxies'), hits.join('\n') + '\n', 'utf8');
  }
  console.log(`[hunt] done: ${hits.length} working proxies written to ${outFile}${flag('--write') ? ' and .proxies' : ''}`);
  process.exit(0);
})().catch((err) => {
  console.error('[hunt]', err.stack || err.message);
  process.exit(1);
});
