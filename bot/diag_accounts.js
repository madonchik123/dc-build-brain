// node diag_accounts.js [_probe_ids.txt]
// Diagnostic: is a failed salt a dead token, a blocked proxy, or a GC throttle?
// Connects a few real accounts three ways and reports what the GC actually returns.
//   group A  direct (no proxy), a few tokens, one after another
//   group B  token[i] through proxy[i], all at once (mirrors production mapping)
//   group C  several tokens through the SAME proxy (per-IP vs per-account)
'use strict';

const fs = require('fs');
const path = require('path');
const { DotaGC } = require('./gc');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function lines(file) {
  const p = path.join(__dirname, file);
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').split(/\s+/).filter(Boolean);
}

function proxyUrl(line) {
  if (line.includes('://')) return line;
  const [host, port, user, pass] = line.split(':');
  return user
    ? `http://${encodeURIComponent(user)}:${encodeURIComponent(pass || '')}@${host}:${port}`
    : `http://${host}:${port}`;
}

const tokens = lines('.refresh_tokens');
const proxies = lines('.proxies').map(proxyUrl);
const idsFile = process.argv[2] || path.join(__dirname, '_probe_ids.txt');
const ids = fs.readFileSync(idsFile, 'utf8').split(/\s+/).filter(Boolean);
const REQ_TIMEOUT = Number(process.argv[3]) || 15000;

async function probe(label, token, proxy, idList) {
  const row = { label, via: proxy ? 'proxy' : 'direct', connect: '', req: 0, ok: 0, timeouts: 0, results: {} };
  const gc = new DotaGC(proxy, label);
  const t0 = Date.now();
  try {
    await Promise.race([
      gc.connect(token),
      new Promise((_, rej) => setTimeout(() => rej(new Error('connect timeout')), 90000)),
    ]);
    row.connect = `${((Date.now() - t0) / 1000).toFixed(1)}s`;
  } catch (err) {
    row.connect = `FAIL ${err.message}`;
    gc.close();
    return row;
  }
  for (const id of idList) {
    row.req++;
    const msg = await gc.matchDetails(id, REQ_TIMEOUT);
    if (!msg) {
      row.timeouts++;
      continue;
    }
    const r = String(msg.result ?? 'none');
    row.results[r] = (row.results[r] || 0) + 1;
    const salt = msg.match?.replay_salt;
    if (Number(msg.result) === 1 && salt != null && String(salt) !== '' && String(salt) !== '0') row.ok++;
  }
  gc.close();
  return row;
}

function show(row) {
  const res = Object.entries(row.results).map(([k, v]) => `${k}x${v}`).join(' ') || '-';
  const flag = row.ok > 0 ? 'OK ' : row.timeouts === row.req ? 'DEAD(silent)' : 'BAD';
  console.log(
    `${flag.padEnd(12)} ${row.label.padEnd(12)} ${row.via.padEnd(6)} connect=${String(row.connect).padEnd(10)} ` +
      `req=${row.req} ok=${row.ok} timeouts=${row.timeouts} results[${res}]`,
  );
}

(async () => {
  console.log(`tokens=${tokens.length} proxies=${proxies.length} probeIds=${ids.length} reqTimeout=${REQ_TIMEOUT}ms\n`);

  console.log('=== group A: direct, sequential (is the account itself alive?) ===');
  for (let i = 0; i < Math.min(3, tokens.length); i++) {
    show(await probe(`A-token${i + 1}`, tokens[i], null, ids.slice(0, 3)));
    await sleep(8000);
  }

  console.log('\n=== group B: token[i] via proxy[i], concurrent (production mapping) ===');
  const nB = Math.min(proxies.length, tokens.length);
  const bRows = await Promise.all(
    Array.from({ length: nB }, (_, i) => probe(`B-acct${i + 1}`, tokens[i], proxies[i], ids.slice(0, 3))),
  );
  bRows.forEach(show);

  console.log('\n=== group C: three accounts through proxy[0], sequential (per-IP vs per-account) ===');
  for (let j = 0; j < 3; j++) {
    show(await probe(`C-acct${j + 11}`, tokens[10 + j], proxies[0], ids.slice(0, 3)));
    await sleep(2000);
  }

  const all = [...bRows];
  const okB = bRows.filter((r) => r.ok > 0).length;
  console.log(
    `\nsummary: group B ${okB}/${bRows.length} proxies produced salts; ` +
      `${bRows.filter((r) => r.timeouts === r.req).length}/${bRows.length} were fully silent`,
  );
  process.exit(0);
})().catch((err) => {
  console.error(err.stack || err.message || err);
  process.exit(1);
});
