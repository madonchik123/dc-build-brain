// node audit_tokens.js [--from 0] [--limit 100] [--conc 3]
// Classifies every refresh token DIRECT (no proxy): good / banned (GC silent) / connect-fail.
// Writes bot/_token_audit.jsonl (resumable) and prints a summary. Read-only on the token list.
'use strict';

const fs = require('fs');
const path = require('path');
const { DotaGC } = require('./gc');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function arg(name, d) {
  const i = process.argv.indexOf(name);
  return i > 0 ? Number(process.argv[i + 1]) : d;
}

const tokens = fs.readFileSync(path.join(__dirname, '.refresh_tokens'), 'utf8').split(/\s+/).filter(Boolean);
const ids = fs.readFileSync(path.join(__dirname, '_probe_ids.txt'), 'utf8').split(/\s+/).filter(Boolean);
const from = arg('--from', 0);
const limit = Math.min(arg('--limit', tokens.length), tokens.length - from);
const conc = arg('--conc', 3);
const auditFile = path.join(__dirname, '_token_audit.jsonl');

const done = new Map();
if (fs.existsSync(auditFile)) {
  for (const line of fs.readFileSync(auditFile, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      done.set(r.index, r);
    } catch {}
  }
}

async function probeOne(token, index) {
  const a = ids[index % ids.length];
  const b = ids[(index + 1) % ids.length];
  const gc = new DotaGC(null, `audit-${index + 1}`);
  const row = { index, at: new Date().toISOString(), status: '', connect: '', ok: 0, timeouts: 0, results: {} };
  const t0 = Date.now();
  try {
    await Promise.race([
      gc.connect(token),
      new Promise((_, rej) => setTimeout(() => rej(new Error('connect timeout')), 45000)),
    ]);
    row.connect = +((Date.now() - t0) / 1000).toFixed(1);
  } catch (err) {
    row.status = 'conn_fail';
    row.error = err.message;
    gc.close();
    return row;
  }
  for (const id of [a, b]) {
    const msg = await gc.matchDetails(id, 12000);
    if (!msg) {
      row.timeouts++;
      continue;
    }
    const r = String(msg.result ?? 'none');
    row.results[r] = (row.results[r] || 0) + 1;
    const s = msg.match?.replay_salt;
    if (Number(msg.result) === 1 && s != null && String(s) !== '' && String(s) !== '0') row.ok++;
  }
  gc.close();
  row.status = row.ok > 0 ? 'good' : row.timeouts === 2 ? 'banned' : 'denied';
  return row;
}

(async () => {
  const todo = [];
  for (let i = from; i < from + limit; i++) if (!done.has(i)) todo.push(i);
  console.log(`auditing ${todo.length} tokens (${done.size} cached), concurrency ${conc}\n`);

  let cursor = 0;
  let good = 0, banned = 0, connf = 0, denied = 0;
  const out = fs.createWriteStream(auditFile, { flags: 'a' });

  async function worker() {
    while (true) {
      const k = cursor++;
      if (k >= todo.length) return;
      const i = todo[k];
      const row = await probeOne(tokens[i], i);
      out.write(JSON.stringify(row) + '\n');
      if (row.status === 'good') good++;
      else if (row.status === 'banned') banned++;
      else if (row.status === 'conn_fail') connf++;
      else denied++;
      console.log(
        `${String(k + 1).padStart(3)}/${todo.length} #${String(i + 1).padStart(3)} ${row.status.padEnd(9)} ` +
          `ok=${row.ok} timeouts=${row.timeouts} connect=${row.connect}s`,
      );
    }
  }

  await Promise.all(Array.from({ length: conc }, worker));
  await new Promise((r) => out.end(r));

  // summary over the whole audit file
  const all = [...done.values()];
  for (const line of fs.readFileSync(auditFile, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { const r = JSON.parse(line); all.push(r); } catch {}
  }
  const tally = all.reduce((m, r) => ((m[r.status] = (m[r.status] || 0) + 1), m), {});
  console.log('\n=== this pass ===');
  console.log(`good=${good} banned=${banned} conn_fail=${connf} denied=${denied}`);
  console.log('=== whole audit ===', JSON.stringify(tally));
  const bad = all.filter((r) => r.status !== 'good').map((r) => r.index + 1).sort((x, y) => x - y);
  console.log('bad token numbers (1-based):', bad.join(', '));
  process.exit(0);
})().catch((e) => { console.error(e.stack || e.message); process.exit(1); });
