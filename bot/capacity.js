// node capacity.js [--accounts 95] [--proxies 0] [--runs 4] [--account-daily 100]
//                  [--ip-daily 500] [--accounts-per-ip 4] [--target 2500]
//
// Prints what the daily budget actually allows, which limit binds first, and the
// per-run settings that keep every account and IP under the line. Pure arithmetic,
// no network. Run it after changing the account count or the proxy pool.
'use strict';

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  if (i < 0 || process.argv[i + 1] == null) return fallback;
  const value = Number(process.argv[i + 1]);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

const accounts = arg('--accounts', 95);
const proxies = arg('--proxies', 0);
const runs = Math.max(1, arg('--runs', 4));
const accountDaily = arg('--account-daily', 100);
const ipDaily = arg('--ip-daily', 500);
const accountsPerIp = arg('--accounts-per-ip', 4);
const target = arg('--target', 2500);
const retryOverhead = arg('--retry-overhead', 1.1); // requests per resolved match

const pad = (s, n) => String(s).padStart(n);
const num = (n) => n.toLocaleString('en-US');

// Three hard ceilings. Whichever is smallest is what the day actually delivers.
const byAccounts = accounts * accountDaily;
const byIps = proxies > 0 ? proxies * ipDaily : ipDaily;
const byIpAccountCap = proxies > 0
  ? proxies * accountsPerIp * accountDaily
  : Math.floor(ipDaily / accountDaily) * accountDaily;

const dailyRequests = Math.min(byAccounts, byIps, byIpAccountCap);
const perRun = Math.floor(dailyRequests / runs);
const dailyMatches = Math.floor(dailyRequests / retryOverhead);

const limits = [
  ['accounts', byAccounts, `${num(accounts)} accounts x ${accountDaily}/day`],
  ['ip requests', byIps, proxies ? `${num(proxies)} ips x ${ipDaily}/day` : `1 direct ip x ${ipDaily}/day`],
  ['ip account slots', byIpAccountCap,
    proxies ? `${num(proxies)} ips x ${accountsPerIp} accounts x ${accountDaily}` : `1 ip x ${accountsPerIp} accounts x ${accountDaily}`],
].sort((a, b) => a[1] - b[1]);

const binding = limits[0];

console.log('');
console.log('  daily capacity');
console.log('  ' + '-'.repeat(58));
for (const [name, value, why] of limits) {
  const mark = name === binding[0] ? '  <- binding' : '';
  console.log(`  ${name.padEnd(18)} ${pad(num(value), 10)}  ${why}${mark}`);
}
console.log('  ' + '-'.repeat(58));
console.log(`  requests/day       ${pad(num(dailyRequests), 10)}  (${num(Math.floor(dailyRequests / runs))} per run at ${runs} runs)`);
console.log(`  matches/day        ${pad(num(dailyMatches), 10)}  (${retryOverhead} requests per match incl. retries)`);
console.log('');

const perAccountPerRun = Math.floor(perRun / Math.max(1, accounts));
const perIpPerRun = proxies > 0 ? Math.floor(perRun / proxies) : perRun;

console.log('  settings for the workflow');
console.log('  ' + '-'.repeat(58));
console.log(`  --account-daily ${accountDaily}   --ip-daily ${ipDaily}   --accounts-per-ip ${accountsPerIp}`);
console.log(`  --per-account ${perAccountPerRun}   <- ${accounts} accounts x ${perAccountPerRun} = ${num(accounts * perAccountPerRun)} per run`);
console.log(`  per ip per run     ~${perIpPerRun} of ${ipDaily}/day (${runs} runs = ${perIpPerRun * runs}/day)`);
console.log('');

// How far the current pool goes against a target, and what would have to grow.
const targetDailyRequests = Math.round(target * retryOverhead);
const accountsNeeded = Math.ceil(targetDailyRequests / accountDaily);
const ipsNeeded = Math.ceil(targetDailyRequests / ipDaily);

console.log(`  against a target of ${num(target)} matches/day`);
console.log('  ' + '-'.repeat(58));
if (dailyRequests >= targetDailyRequests) {
  console.log(`  covered: ${num(dailyMatches)} matches/day available at ${runs} runs/day`);
} else {
  console.log(`  short by ${num(targetDailyRequests - dailyRequests)} requests/day`);
}
console.log(`  needs ${num(accountsNeeded)} accounts (have ${num(accounts)}) or ${num(ipsNeeded)} ips (have ${num(proxies || 1)})`);
console.log('');

console.log('  shadowban rules this enforces');
console.log('  ' + '-'.repeat(58));
console.log(`  no account goes over ${accountDaily} requests in a UTC day, whatever the run count`);
console.log(`  no ip goes over ${ipDaily} requests, and no ip carries more than ${accountsPerIp} accounts`);
console.log('  counters reset at UTC midnight and live in a ledger, so a cancelled run');
console.log('  still counts against the budget');
console.log('');
