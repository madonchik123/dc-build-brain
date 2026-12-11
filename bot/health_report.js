// node health_report.js [--health .health.json] [--json]
//
// Prints what the last runs learned: which accounts are banned, which are merely
// rate-limited until the UTC reset, which proxies are dead or blocking the GC, and
// which IPs look throttled. Hashes only, no tokens or addresses.
'use strict';

const path = require('path');
const { Health } = require('./health');

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i > 0 && process.argv[i + 1] != null ? process.argv[i + 1] : fallback;
}

const file = arg('--health', path.join(__dirname, '.health.json'));
const health = new Health(file, { verbose: false });
const rows = health.table();

if (process.argv.includes('--json')) {
  console.log(JSON.stringify(health.data, null, 2));
  process.exit(0);
}

const pad = (s, n) => String(s ?? '').padEnd(n).slice(0, n);
const statusOrder = { banned: 0, rate_limited: 1, suspect: 2, ok: 3, unknown: 4 };
rows.sort((a, b) => (statusOrder[a.status] ?? 9) - (statusOrder[b.status] ?? 9));

console.log('');
console.log(`  ${pad('account', 14)}${pad('status', 14)}${pad('usable', 8)}${pad('salts', 7)}${pad('silent', 8)}${pad('cfail', 7)}quarantined until`);
console.log('  ' + '-'.repeat(84));
for (const row of rows) {
  console.log(
    `  ${pad(row.key, 14)}${pad(row.status, 14)}${pad(row.usable ? 'yes' : 'no', 8)}` +
    `${pad(row.salts, 7)}${pad(row.silences, 8)}${pad(row.connFails, 7)}` +
    `${row.quarantinedUntil ? row.quarantinedUntil.replace('T', ' ').slice(0, 19) : '-'}`,
  );
}

const proxies = Object.entries(health.data.proxies);
if (proxies.length) {
  console.log('');
  console.log(`  ${pad('proxy', 14)}${pad('status', 14)}${pad('salts', 7)}${pad('silent', 8)}${pad('cfail', 7)}evidence`);
  console.log('  ' + '-'.repeat(84));
  for (const [key, rec] of proxies.sort((a, b) => (statusOrder[a[1].status] ?? 9) - (statusOrder[b[1].status] ?? 9))) {
    console.log(
      `  ${pad(key, 14)}${pad(rec.status, 14)}${pad(rec.salts, 7)}${pad(rec.silences, 8)}` +
      `${pad(rec.connFails, 7)}${rec.evidence || '-'}`,
    );
  }
}

const ips = Object.entries(health.data.ips);
if (ips.length) {
  console.log('');
  console.log('  ips');
  console.log('  ' + '-'.repeat(84));
  for (const [key, rec] of ips) {
    const until = rec.quarantinedUntil ? ` until ${rec.quarantinedUntil.replace('T', ' ').slice(0, 19)}` : '';
    console.log(`  ${pad(key, 14)}accounts=${(rec.accounts || []).length}  silent=${rec.silences}${until}  ${rec.evidence || ''}`);
  }
}

console.log('');
console.log(`  ${health.saveAndReport()}`);
console.log('');
