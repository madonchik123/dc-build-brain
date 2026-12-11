// node capacity.js [--accounts 121] [--proxies 10] [--runs 4]
//                  [--account-daily 100] [--ip-daily 500]
//                  [--accounts-per-ip N] [--max-count N] [--emit-env]
//
// Prints what the daily budget actually allows, which limit binds first, and the
// per-run settings that keep every account and IP under the line. Pure arithmetic,
// no network. Run it after changing the account count or the proxy pool.
//
// With --emit-env the table goes to stderr and four KEY=VALUE lines go to stdout,
// ready to append to $GITHUB_ENV:
//
//   MATCH_COUNT       how many match ids this round should sample
//   ACCOUNTS_PER_IP   how many accounts one proxy may carry this round
//   PER_ACCOUNT       how many requests one account may make this round
//   RUNS_PER_DAY      the round count the numbers assume
//
// So the workflow no longer carries a hand-picked count. Ten proxies with 121
// accounts produce 1,250 ids a round (5 accounts per proxy); two thousand proxies
// with 880 accounts produce 22,000 (1 account per proxy), which is the account
// ceiling, not the IP one.
'use strict';

const fs = require('fs');

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  if (i < 0 || process.argv[i + 1] == null) return fallback;
  const value = Number(process.argv[i + 1]);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function strArg(name) {
  const i = process.argv.indexOf(name);
  if (i < 0) return null;
  return process.argv[i + 1] || null;
}

// Count the pools, minus whatever a previous run quarantined. New accounts or
// proxies that the ledger has never seen are counted as usable: they may work,
// and the salts run will find out. This is what keeps the sample size honest
// when most of the proxy list turns out to be dead weight.
function usable(records, total) {
  const list = Object.values(records || {});
  const down = list.filter(
    (r) => r.quarantinedUntil && Date.parse(r.quarantinedUntil) > Date.now(),
  ).length;
  return Math.max(0, list.length - down) + Math.max(0, total - list.length);
}

const healthFile = strArg('--health');
let health = null;
if (healthFile) {
  try {
    health = JSON.parse(fs.readFileSync(healthFile, 'utf8'));
  } catch {
    health = null;
  }
}

const rawAccounts = arg('--accounts', 95);
const rawProxies = arg('--proxies', 0);
const accounts = health ? usable(health.accounts, rawAccounts) : rawAccounts;
const proxies = health ? usable(health.proxies, rawProxies) : rawProxies;
const runs = Math.max(1, arg('--runs', 4));
const accountDaily = arg('--account-daily', 100);
const ipDaily = arg('--ip-daily', 500);
const retryOverhead = arg('--retry-overhead', 1.1); // requests per resolved match
const maxCount = arg('--max-count', 0); // 0 = do not cap the round
const emitEnv = process.argv.includes('--emit-env');
const line = emitEnv ? console.error : console.log;

const pad = (s, n) => String(s).padStart(n);
const num = (n) => n.toLocaleString('en-US');

// One round may spend 1/runs of each account's day. With four rounds that is 25,
// which is exactly why running more often cannot push an account past 100.
const perAccountPerRun = Math.max(1, Math.floor(accountDaily / runs));

// Whichever pool runs dry first sets the day: accounts x 100, or ips x 500.
const byAccounts = accounts * accountDaily;
const byIps = proxies > 0 ? proxies * ipDaily : ipDaily;
const baseRequests = Math.min(byAccounts, byIps);

// How many accounts the round needs, and how many of them one IP has to carry.
// This is the setting that used to be guessed (4 or 5) and is wrong at both ends:
// too low leaves IP room unused, too high plans accounts that cannot be served.
const accountsPerRun = Math.max(1, Math.ceil(Math.floor(baseRequests / runs) / perAccountPerRun));
const neededPerIp = proxies > 0
  ? Math.max(1, Math.ceil(accountsPerRun / proxies))
  : accountsPerRun;
const accountsPerIp = arg('--accounts-per-ip', 0) || neededPerIp;

// Three hard ceilings. Whichever is smallest is what the day actually delivers.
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

if (health) {
  line('');
  line(`  pools from the ledger: ${num(rawAccounts)} accounts (${num(accounts)} usable), ` +
    `${num(rawProxies)} proxies (${num(proxies)} usable)`);
}

line('');
line('  daily capacity');
line('  ' + '-'.repeat(58));
for (const [name, value, why] of limits) {
  const mark = name === binding[0] ? '  <- binding' : '';
  line(`  ${name.padEnd(18)} ${pad(num(value), 10)}  ${why}${mark}`);
}
line('  ' + '-'.repeat(58));
line(`  requests/day       ${pad(num(dailyRequests), 10)}  (${num(perRun)} per run at ${runs} runs)`);
line(`  matches/day        ${pad(num(dailyMatches), 10)}  (${retryOverhead} requests per match incl. retries)`);
line('');

const perIpPerRun = proxies > 0 ? Math.floor(perRun / proxies) : perRun;

line('  settings for the workflow');
line('  ' + '-'.repeat(58));
line(`  --account-daily ${accountDaily}   --ip-daily ${ipDaily}   --accounts-per-ip ${accountsPerIp}`);
line(`  --per-account ${perAccountPerRun}   <- ${accountsPerRun} accounts x ${perAccountPerRun} = ${num(accountsPerRun * perAccountPerRun)} per run`);
line(`  per ip per run     ~${perIpPerRun} of ${ipDaily}/day (${runs} runs = ${perIpPerRun * runs}/day)`);
line(`  sample size        ${num(Math.min(perRun, maxCount || perRun))} match ids this round`);
line('');

// How far the current pool goes against a target, and what would have to grow.
const target = arg('--target', 0);
if (target > 0) {
  const targetDailyRequests = Math.round(target * retryOverhead);
  const accountsNeeded = Math.ceil(targetDailyRequests / accountDaily);
  const ipsNeeded = Math.ceil(targetDailyRequests / ipDaily);

  line(`  against a target of ${num(target)} matches/day`);
  line('  ' + '-'.repeat(58));
  if (dailyRequests >= targetDailyRequests) {
    line(`  covered: ${num(dailyMatches)} matches/day available at ${runs} runs/day`);
  } else {
    line(`  short by ${num(targetDailyRequests - dailyRequests)} requests/day`);
  }
  line(`  needs ${num(accountsNeeded)} accounts (have ${num(accounts)}) or ${num(ipsNeeded)} ips (have ${num(proxies || 1)})`);
  line('');
}

line('  shadowban rules this enforces');
line('  ' + '-'.repeat(58));
line(`  no account goes over ${accountDaily} requests in a UTC day, whatever the run count`);
line(`  no ip goes over ${ipDaily} requests, and no ip carries more than ${accountsPerIp} accounts`);
line('  counters reset at UTC midnight and live in a ledger, so a cancelled run');
line('  still counts against the budget');
line('');

if (emitEnv) {
  // One request per match: retries and control probes ride the same daily budget,
  // so asking for more ids than requests cannot buy more salts.
  const matchCount = maxCount > 0 ? Math.min(perRun, maxCount) : perRun;
  console.log(`MATCH_COUNT=${matchCount}`);
  console.log(`ACCOUNTS_PER_IP=${accountsPerIp}`);
  console.log(`PER_ACCOUNT=${perAccountPerRun}`);
  console.log(`RUNS_PER_DAY=${runs}`);
  console.log(`DAILY_MATCHES=${dailyMatches}`);
}
