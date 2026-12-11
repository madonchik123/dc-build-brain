// node salts.js <ids.txt> <out.jsonl>
//   [--concurrency 20]      accounts connected at once
//   [--inflight 4]          MatchDetails requests in flight per account
//   [--per-account 0]       requests this run per account (0 = whatever the daily budget allows)
//   [--account-daily 100]   hard ceiling of requests per account per UTC day
//   [--ip-daily 500]        hard ceiling of requests per egress IP per UTC day
//   [--accounts-per-ip 4]   distinct accounts one IP may carry per day
//   [--state .budget.json]  daily ledger; survives between runs
//   [--assign spread]       spread | dedicated (one account per IP when ips allow)
//   [--rate 0]              global requests/second cap (0 = per-account pacing only)
//   [--account-rate 5]      requests/second per account
//   [--login-rate 2]        Steam logins/second (across the run)
//   [--timeout 8]           seconds to wait for one MatchDetails answer
//   [--silent-after 5]      consecutive timeouts before an account is retired
//   [--minutes 90]          run budget
//   [--max-attempts 2]      tries per match across all accounts
//   [--proxies]             route through STEAM_PROXIES* / .proxies (off by default)
//   [--proxies-file f]      read proxies from an explicit file (a 2000-line list)
//   [--plan]                print the day's capacity and exit, no network
//   [--deferred-out file]   ids that did not resolve
//
// Tokens: STEAM_REFRESH_TOKENS and STEAM_REFRESH_TOKENS_1, _2, ... (GitHub's 48 KB
// secret limit is worked around by splitting), else .refresh_tokens / .refresh_token.
// Proxies: STEAM_PROXIES, _1, ... else .proxies.
//
// Budget model. The GC throttles an account after roughly 100 requests and an IP
// after roughly 500, and both counters reset at UTC midnight. This script refuses to
// cross either line, records every request in a ledger keyed by token/IP hashes, and
// rolls the counters over at midnight. That is what keeps a 4-runs-a-day schedule from
// quietly walking each account past its daily allowance and getting it shadowbanned.
'use strict';

const fs = require('fs');
const path = require('path');
const { DotaGC } = require('./gc');
const { Budget } = require('./budget');
const { Health, digest, nextUtcMidnight } = require('./health');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  if (i < 0 || process.argv[i + 1] == null) return fallback;
  const value = Number(process.argv[i + 1]);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function stringArg(name, fallback = null) {
  const i = process.argv.indexOf(name);
  return i < 0 || process.argv[i + 1] == null ? fallback : process.argv[i + 1];
}

function flag(name) {
  return process.argv.includes(name);
}

// Read every env var whose name is PREFIX or PREFIX_<n>, so a secret too big for
// GitHub's 48 KB limit can be split across STEAM_REFRESH_TOKENS_1..N.
function envValues(prefix) {
  const out = [];
  for (const [key, value] of Object.entries(process.env)) {
    if (key === prefix || new RegExp(`^${prefix}_\\d+$`).test(key)) {
      if (value) out.push(value);
    }
  }
  return out.join('\n').split(/\s+/).filter(Boolean);
}

function fileValues(files) {
  const all = new Set();
  for (const file of files) {
    const p = path.isAbsolute(file) ? file : path.join(__dirname, file);
    if (!fs.existsSync(p)) continue;
    for (const value of fs.readFileSync(p, 'utf8').split(/\s+/)) {
      if (value) all.add(value);
    }
  }
  return [...all];
}

// "host:port:user:pass" -> "http://user:pass@host:port"
function proxyUrl(line) {
  if (line.includes('://')) return line;
  const [host, port, user, pass] = line.split(':');
  return user
    ? `http://${encodeURIComponent(user)}:${encodeURIComponent(pass || '')}@${host}:${port}`
    : `http://${host}:${port}`;
}

(async () => {
  const [idsFile, outFile] = process.argv.slice(2);
  if (!idsFile || !outFile) {
    throw new Error('usage: node salts.js <ids.txt> <out.jsonl> [--concurrency 20] [--inflight 4]');
  }

  const concurrency = Math.max(1, arg('--concurrency', 20));
  const inflight = Math.max(1, arg('--inflight', 4));
  const perAccount = arg('--per-account', 0); // 0 = let the daily budget decide
  const accountRate = arg('--account-rate', 5);
  const globalRate = arg('--rate', 0);
  const loginRate = arg('--login-rate', 2);
  const timeoutMs = Math.max(1000, arg('--timeout', 8) * 1000);
  const silentAfter = Math.max(1, arg('--silent-after', 5));
  const maxAttempts = Math.max(1, arg('--max-attempts', 2));
  const deadline = Date.now() + arg('--minutes', 90) * 60000;
  const deferredOut = stringArg('--deferred-out');
  const assignMode = stringArg('--assign', 'spread');
  const planOnly = flag('--plan');

  const accountDaily = arg('--account-daily', 100);
  const ipDaily = arg('--ip-daily', 500);
  const accountsPerIp = arg('--accounts-per-ip', 4);

  const tokens = envValues('STEAM_REFRESH_TOKENS').length
    ? [...new Set(envValues('STEAM_REFRESH_TOKENS'))]
    : fileValues(['.refresh_tokens', '.refresh_token']);
  if (tokens.length === 0) {
    throw new Error('no refresh token; run login.js or login_many.js first');
  }

  const proxiesFile = stringArg('--proxies-file');
  const useProxies = flag('--proxies') || flag('--use-proxies') || Boolean(proxiesFile);
  const proxyLines = useProxies
    ? (proxiesFile
      ? fileValues([proxiesFile])
      : (envValues('STEAM_PROXIES').length
        ? envValues('STEAM_PROXIES')
        : fileValues(['.proxies'])))
    : [];
  const proxies = [...new Set(proxyLines.map(proxyUrl))];

  const stateFile = stringArg('--state', path.join(__dirname, '.budget.json'));
  // Rotating cloud runners get a different address on every job, so sharing one
  // 'direct' counter across them would waste most of the day's allowance. A static
  // line must NOT use this: it would multiply the real per-IP spend by the run count.
  const directKey = stringArg(
    '--direct-key',
    flag('--direct-per-run') && process.env.GITHUB_RUN_ID ? `run-${process.env.GITHUB_RUN_ID}` : 'direct',
  );
  const ipKeyOf = (proxy) => (proxy ? digest(proxy) : directKey);
  const budget = new Budget(stateFile, { accountDaily, ipDaily, accountsPerIp, directKey });

  // Health: remember which accounts and proxies misbehaved, and why.
  const healthFile = stringArg('--health', path.join(__dirname, '.health.json'));
  const probeEnabled = !flag('--no-probe');
  const probeBudgetMax = arg('--probes', 25);
  let probesUsed = 0;
  const health = new Health(healthFile);

  // Output rows already in the file count as done, but only when they carry a real salt.
  const done = new Set();
  if (fs.existsSync(outFile)) {
    for (const line of fs.readFileSync(outFile, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line);
        if (row.salt != null && String(row.salt) !== '' && String(row.salt) !== '0') {
          done.add(String(row.match_id));
        }
      } catch (err) {
        console.warn('[salts] ignoring malformed existing row:', err.message);
      }
    }
  }

  const allIds = [...new Set(
    fs.readFileSync(idsFile, 'utf8').split(/\s+/).filter((id) => /^\d+$/.test(id)),
  )];
  const queue = allIds.filter((id) => !done.has(id));
  const retry = [];
  const retrySet = new Set();
  const attempts = new Map();
  const deferred = new Set();
  const tried = new Set(); // `${accountKey}:${matchId}` so one account never asks twice
  const answerable = new Set(); // ids at least one account got a salt for

  function scheduleRetry(id) {
    if (!retrySet.has(id)) {
      retrySet.add(id);
      retry.push(id);
    }
  }

  // ---- capacity plan -------------------------------------------------------
  // Assign each account one IP, never letting an IP take more accounts than
  // --accounts-per-ip or more requests than --ip-daily. Accounts whose daily
  // allowance is gone are simply not planned.
  const plannedOnIp = new Map(); // proxy -> Set(token) reserved this run
  const plan = [];
  let skippedBudget = 0;
  let skippedIp = 0;
  let skippedHealth = 0;

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const left = budget.accountLeft(token);
    if (left <= 0) {
      skippedBudget++;
      continue;
    }
    // Quarantined by a previous run's verdict (banned, or throttled until reset).
    if (!health.accountUsable(token)) {
      skippedHealth++;
      continue;
    }

    let proxy = null;
    if (proxies.length) {
      let found = false;
      const usable = (candidate) =>
        budget.ipLeft(candidate) > 0 &&
        health.proxyUsable(candidate) &&
        health.ipUsable(digest(candidate));

      if (assignMode === 'dedicated') {
        // Prefer a private IP: the account's own index, but only if it is unclaimed.
        const preferred = proxies[i % proxies.length];
        const set = plannedOnIp.get(preferred) || new Set();
        if (usable(preferred) && (set.has(token) || set.size < accountsPerIp)) {
          set.add(token);
          plannedOnIp.set(preferred, set);
          proxy = preferred;
          found = true;
        }
      }
      for (let k = 0; !found && k < proxies.length; k++) {
        const candidate = proxies[(i + k) % proxies.length];
        if (!usable(candidate)) continue;
        const set = plannedOnIp.get(candidate) || new Set();
        if (set.size >= accountsPerIp && !set.has(token)) continue;
        set.add(token);
        plannedOnIp.set(candidate, set);
        proxy = candidate;
        found = true;
      }
      if (!found) {
        skippedIp++;
        continue;
      }
    } else if (budget.ipLeft(null) <= 0 || !health.ipUsable('direct')) {
      skippedIp++;
      continue;
    }

    const allowance = perAccount > 0 ? Math.min(perAccount, left) : left;
    plan.push({ token, index: i, proxy, allowance, accountKey: `account-${i + 1}` });
  }

  // When several accounts share one IP, split that IP's remaining daily room
  // between them up front, so the plan matches what can actually be spent.
  const byProxy = new Map();
  for (const entry of plan) {
    const key = entry.proxy || 'direct';
    if (!byProxy.has(key)) byProxy.set(key, []);
    byProxy.get(key).push(entry);
  }
  for (const [key, list] of byProxy) {
    const room = budget.ipLeft(key === 'direct' ? null : key);
    const share = Math.floor(room / list.length);
    for (const entry of list) entry.allowance = Math.min(entry.allowance, share);
  }
  for (let i = plan.length - 1; i >= 0; i--) {
    if (plan[i].allowance <= 0) {
      plan.splice(i, 1);
      skippedIp++;
    }
  }

  const plannedRequests = plan.reduce((sum, entry) => sum + entry.allowance, 0);
  console.log(`[salts] ${queue.length} to ask, ${done.size} already done`);
  console.log(`[budget] ${budget.report(tokens, proxies)}`);
  console.log(
    `[salts] planned ${plan.length} accounts, ${plannedRequests} requests this run` +
    `${skippedBudget ? `, ${skippedBudget} at their daily limit` : ''}` +
    `${skippedHealth ? `, ${skippedHealth} quarantined` : ''}` +
    `${skippedIp ? `, ${skippedIp} had no IP left` : ''}`,
  );
  console.log(`[health] ${health.saveAndReport()}`);
  if (plannedRequests === 0) {
    console.log('[salts] no budget left today; nothing to do until the UTC rollover');
  }
  if (planOnly) {
    budget.save(true);
    return;
  }

  const out = fs.createWriteStream(outFile, { flags: 'a' });
  let salts = 0;
  let requests = 0;
  let accountsUsed = 0;

  // Pacing gates. Each account gets its own gate so `--account-rate` is per
  // connection; the optional global gate caps the whole run to protect the egress IP.
  let globalGate = Date.now();
  function makeGate(rate) {
    let next = 0;
    return async () => {
      if (!rate) return;
      const now = Date.now();
      const at = Math.max(now, next);
      next = at + 1000 / rate;
      if (at > now) await sleep(at - now);
    };
  }
  async function paceGlobal() {
    if (!globalRate) return;
    const now = Date.now();
    const at = Math.max(now, globalGate);
    globalGate = at + 1000 / globalRate;
    if (at > now) await sleep(at - now);
  }

  let loginGate = Date.now();
  async function paceLogin() {
    if (!loginRate) return;
    const now = Date.now();
    const at = Math.max(now, loginGate);
    loginGate = at + 1000 / loginRate;
    if (at > now) await sleep(at - now);
  }

  // Pop the next match this account has not tried yet. Fresh ids first, then retries.
  function takeNext(accountKey) {
    for (let guard = 0; guard < queue.length; guard++) {
      const id = queue.pop();
      if (done.has(id) || (attempts.get(id) || 0) >= maxAttempts) continue;
      if (tried.has(`${accountKey}:${id}`)) {
        scheduleRetry(id);
        continue;
      }
      return id;
    }
    while (retry.length) {
      const id = retry.shift();
      retrySet.delete(id);
      if (done.has(id) || (attempts.get(id) || 0) >= maxAttempts) continue;
      if (tried.has(`${accountKey}:${id}`)) continue;
      return id;
    }
    return null;
  }

  function finish(id, msg) {
    const returnedId = msg?.match?.match_id != null ? String(msg.match.match_id) : null;
    const salt = msg?.match?.replay_salt;
    if (!msg || Number(msg.result) !== 1 || returnedId !== id || salt == null || String(salt) === '' || String(salt) === '0') {
      const count = (attempts.get(id) || 0) + 1;
      attempts.set(id, count);
      const reason = !msg
        ? 'timeout'
        : `result=${msg.result ?? 'missing'}, returned=${returnedId ?? 'no match id'}, salt=${Boolean(salt)}`;
      if (count < maxAttempts) {
        scheduleRetry(id);
        console.log(`[salts] retry planned ${id} (${count}/${maxAttempts}): ${reason}`);
      } else {
        deferred.add(id);
        console.log(`[salts] deferred ${id} after ${count}: ${reason}`);
      }
      return false;
    }

    const m = msg.match;
    out.write(JSON.stringify({
      match_id: id,
      result: msg.result,
      cluster: m.cluster,
      salt: String(salt),
      replay_state: m.replay_state || 0,
      game_mode: m.game_mode,
      outcome: m.match_outcome,
      duration: m.duration,
    }) + '\n');
    done.add(id);
    // Somebody answered this match, so a silence on it is the lane's fault, not the
    // match's. This set is what makes fault attribution possible without extra calls.
    answerable.add(id);
    salts++;
    budget.addSalt();
    return true;
  }

  // One control request through a chosen gateway. Used only to decide who is at
  // fault; it is charged to the ledger like any other request.
  async function probeSalt(token, gatewayProxy, matchId, label) {
    if (!budget.canSpend(token, gatewayProxy)) return { ok: false, reason: 'no budget' };
    budget.spend(token, gatewayProxy);
    probesUsed++;
    requests++;
    const gc = new DotaGC(gatewayProxy, label, { verbose: false });
    try {
      try {
        await gc.connect(token);
      } catch (err) {
        return { ok: false, connectFail: true, reason: err.message };
      }
      const msg = await gc.matchDetails(matchId, timeoutMs);
      const ok = Boolean(
        msg && Number(msg.result) === 1 &&
        msg.match?.replay_salt != null && String(msg.match.replay_salt) !== '' && String(msg.match.replay_salt) !== '0',
      );
      return { ok, msg };
    } finally {
      gc.close();
      budget.save(true);
    }
  }

  const silentByIp = new Map(); // ipKey -> Set(token) retired without a salt this run
  const saltsByGateway = new Map(); // proxy or 'direct' -> salts answered this run
  const quietLanes = new Map(); // proxy -> accounts that got nothing from it this run
  function credit(gateway) {
    const key = gateway || 'direct';
    saltsByGateway.set(key, (saltsByGateway.get(key) || 0) + 1);
  }

  // Decide whether an account, its proxy, or its IP caused the silence, then remember
  // the verdict so the next run does not pay for the same lesson.
  async function attributeAndRetire(entry, state) {
    const { token, proxy, accountKey } = entry;
    const ipKey = proxy ? digest(proxy) : 'direct';
    const silentIds = state.silentIds;
    const hadSalts = state.got > 0;

    health.noteSilence(token, proxy, ipKey, silentIds.length, hadSalts);

    // A lane that answered nothing while the GC was clearly serving someone else
    // is a bad proxy, even when no other account happened to ask the same match.
    // A previously working account is proof enough; an unknown account needs a
    // second quiet account on the same proxy (checked after the lanes finish).
    if (!hadSalts && proxy && state.used >= 3 && salts > 0 && (saltsByGateway.get(proxy) || 0) === 0) {
      if (health.hadSaltsRecently(token)) {
        health.blockProxy(proxy, `${state.used} requests, no salt, while other lanes answered`, 6 * 36e5);
        console.log(`[${accountKey}] proxy answered nothing in ${state.used} requests, quarantined for 6h`);
      } else {
        quietLanes.set(proxy, (quietLanes.get(proxy) || 0) + 1);
      }
    }

    // How many of the failed matches did some other account answer? Those are the
    // only failures that say anything about this lane.
    const confirmed = silentIds.filter((id) => answerable.has(id)).length;

    // Only confirmed silence counts toward an IP verdict. If nobody could answer
    // the matches at all, the matches are stale and the IP is blameless.
    if (!hadSalts && confirmed > 0) {
      if (!silentByIp.has(ipKey)) silentByIp.set(ipKey, new Set());
      silentByIp.get(ipKey).add(token);
    }

    let verdict = health.classifyAccount(token, {
      gotSalts: hadSalts,
      answerableElsewhere: confirmed > 0,
      recentSalts: health.hadSaltsRecently(token),
      silentCount: silentIds.length,
    });

    // Still ambiguous, and the control requests are affordable: try the other road.
    // Proxy lane -> retry direct. Direct lane -> retry through a clean proxy.
    if (verdict.retry === 'probe' && probeEnabled && probesUsed < probeBudgetMax) {
      let altGateway;
      if (proxy) {
        altGateway = null;
      } else {
        altGateway = proxies.find((p) => health.proxyUsable(p) && budget.ipLeft(p) > 0);
      }
      const probeId = altGateway === undefined ? null : takeNext(accountKey);
      if (probeId) {
        probesUsed++;
        tried.add(`${accountKey}:${probeId}`);
        const via = altGateway ? 'proxy' : 'direct';
        const result = await probeSalt(token, altGateway, probeId, `${accountKey}-probe-${via}`);
        if (result.ok) {
          health.noteSuccess(token, altGateway, altGateway ? digest(altGateway) : 'direct');
          if (proxy) {
            health.blockProxy(proxy, 'control request answered direct');
            verdict = { status: 'ok', reason: 'proxy blocks the GC; account answers direct' };
          } else {
            health.quarantineIp('direct', health.ipThrottleMs, 'account answers through a proxy');
            verdict = { status: 'ok', reason: 'direct ip throttled; account answers through a proxy' };
          }
        } else if (result.connectFail) {
          // The control road was unusable, so nothing was learned about the account.
          verdict = { status: 'unknown', reason: `probe could not connect (${result.reason})` };
        } else if (proxy) {
          verdict = { status: 'banned', reason: 'silent direct as well as through the proxy' };
        } else {
          verdict = { status: 'banned', reason: 'silent direct and through a clean proxy' };
        }
      }
    }

    if (verdict.status === 'banned') {
      health.banAccount(token, verdict.reason);
    } else if (verdict.status === 'rate_limited') {
      health.limitAccount(token, verdict.reason);
    }

    console.log(
      `[${accountKey}] verdict: ${verdict.status} - ${verdict.reason} ` +
      `(${state.got} salts, ${silentIds.length} silent, ${confirmed} of them answerable elsewhere)`,
    );
  }

  async function runAccount(entry) {
    const { token, proxy, allowance, accountKey } = entry;
    // The canary runs after planning, so it can condemn a lane that is already in
    // the plan. Do not spend requests on it.
    if (!health.accountUsable(token)) {
      console.log(`[${accountKey}] quarantined before it ran, skipping`);
      return;
    }
    if (proxy && !health.proxyUsable(proxy)) {
      console.log(`[${accountKey}] its proxy was quarantined before it ran, skipping`);
      return;
    }
    await paceLogin();
    const gc = new DotaGC(proxy, accountKey);
    const state = { used: 0, quiet: 0, stop: false, got: 0, silentIds: [] };
    const pace = makeGate(accountRate);

    try {
      try {
        await gc.connect(token);
      } catch (err) {
        console.log(`[${accountKey}] connection failed: ${err.message}`);
        // A failed login is a gateway problem, not an account verdict.
        health.noteConnectFail(token, proxy, proxy ? digest(proxy) : 'direct', err.message);
        return;
      }
      accountsUsed++;
      if (queue.length === 0 && retry.length === 0) {
        console.log(`[${accountKey}] no work left, not using this account`);
        return;
      }

      // A few independent request loops on one GC connection. The GC keys answers by
      // match_id, so interleaving is safe; this is the main speedup over one-at-a-time.
      const loops = Array.from({ length: Math.min(inflight, allowance) }, async () => {
        while (!state.stop && state.used < allowance && Date.now() < deadline) {
          // Check both daily counters before taking work: an over-budget request
          // is exactly what turns a working account into a shadowbanned one.
          if (!budget.canSpend(token, proxy)) {
            state.stop = true;
            budget.save(true);
            return;
          }
          const id = takeNext(accountKey);
          if (!id) return;
          tried.add(`${accountKey}:${id}`);
          budget.spend(token, proxy);
          state.used++;
          requests++;
          if (requests % 10 === 0) budget.save();

          await pace();
          await paceGlobal();
          const msg = await gc.matchDetails(id, timeoutMs);
          if (finish(id, msg)) {
            state.got++;
            credit(proxy);
            state.quiet = 0;
            health.noteSuccess(token, proxy, proxy ? digest(proxy) : 'direct');
          } else {
            if (!msg) state.silentIds.push(id);
            state.quiet++;
            if (!msg && state.quiet >= silentAfter && !state.stop) {
              state.stop = true;
              console.log(
                `[${accountKey}] ${state.quiet} silent answers in a row, retiring early ` +
                `(used ${state.used}/${allowance}, ${state.got} salts)`,
              );
            }
            if (state.stop) return;
          }
        }
      });
      await Promise.all(loops);
    } finally {
      gc.close();
      budget.save(true);
      if (state.silentIds.length) await attributeAndRetire(entry, state);
      console.log(
        `[${accountKey}] done: ${state.got} salts from ${state.used} requests ` +
        `(${budget.accountLeft(token)} of ${accountDaily} left today)`,
      );
    }
  }

  // ---- canary --------------------------------------------------------------
  // When the GC answers nothing at all -- every account, every match -- the lanes
  // would spend their whole allowance proving it. One account, three matches, and
  // the run stops while the day's budget is still intact. Silence here is a service
  // signal, never an account verdict, so nothing is quarantined.
  let canaryFailed = false;
  if (plan.length && !flag('--no-canary')) {
    const first = plan[0];
    const backup = plan.find((e) => e.token !== first.token);
    const picked = [];
    for (let k = 0; k < 3; k++) {
      const id = takeNext(first.accountKey);
      if (!id) break;
      tried.add(`${first.accountKey}:${id}`);
      picked.push(id);
    }

    // One lane is not evidence. Ask the same three matches over a few roads:
    // the planned proxy, a proxy that has answered before, and direct -- all with
    // the same account, so a road that answers condemns the road that did not.
    // If every one of those is silent, a second account on direct separates a bad
    // account from a dead service.
    const lanes = [];
    const seen = new Set();
    const addLane = (proxy, entry, tag) => {
      const key = `${proxy || 'direct'}|${digest(entry.token)}`;
      if (seen.has(key)) return;
      seen.add(key);
      lanes.push({ proxy, entry, tag });
    };
    addLane(first.proxy, first, first.proxy ? 'planned proxy' : 'direct');
    for (const p of proxies) {
      const rec = health.proxyRecord(p);
      if (p !== first.proxy && rec.status === 'ok') {
        addLane(p, first, 'a proxy that has answered');
        break;
      }
    }
    addLane(null, first, 'direct');
    if (backup) addLane(null, backup, `direct as ${backup.accountKey}`);

    const used = [];
    let winner = null;
    for (const lane of lanes) {
      let answered = 0;
      let reached = 0;
      for (const id of picked) {
        if (lane.entry !== first) tried.add(`${lane.entry.accountKey}:${id}`);
        const r = await probeSalt(lane.entry.token, lane.proxy, id, `canary-${lane.tag.replace(/\s+/g, '-')}`);
        if (r.msg) {
          if (finish(id, r.msg)) credit(lane.proxy);
          reached++;
        }
        if (r.ok) answered++;
      }
      if (answered || reached) {
        winner = { ...lane, answered, reached };
        break;
      }
      used.push(lane);
    }

    if (winner) {
      if (winner.entry === first) {
        // The account answered somewhere, so every silent road was the road's fault.
        for (const lane of used) {
          if (lane.proxy) {
            health.blockProxy(lane.proxy, `canary: silent on ${picked.length} matches that ${winner.tag} answered`);
            console.log(`[salts] canary: ${lane.tag} answered nothing, quarantined for ${Math.round(health.proxyBlockMs / 36e5)}h`);
          } else {
            health.quarantineIp('direct', health.ipThrottleMs, `canary: silent on matches that ${winner.tag} answered`);
            console.log('[salts] canary: the direct address answered nothing, quarantined');
          }
        }
        console.log(`[salts] canary: ${winner.answered}/${picked.length} answered via ${winner.tag}, going ahead`);
      } else {
        // The service is fine; the first account is not. Retire it for the day.
        health.limitAccount(first.token, `canary: ${winner.tag} answered the same matches`);
        console.log(`[salts] canary: ${first.accountKey} answered nothing, ${winner.entry.accountKey} did; ` +
          'the first account is throttled until the UTC reset');
      }
    } else if (picked.length >= 2) {
      canaryFailed = true;
      console.log('');
      console.log('  ----------------------------------------------------------------');
      console.log(`  GC answered none of ${picked.length} MatchDetails requests on any road:`);
      console.log(`  ${[...new Set(lanes.map((l) => l.tag))].join(', ')}.`);
      console.log('  Nothing wrong with the accounts: handshake and ClientWelcome are fine,');
      console.log('  the salt request itself is being ignored. Stopping before the budget is');
      console.log('  spent. No account or proxy was blamed. Re-run when the GC answers again,');
      console.log('  or pass --no-canary to probe by hand.');
      console.log('  ----------------------------------------------------------------');
      console.log('');
      // The matches were not the problem either, so put them back rather than
      // pretending they were answered.
      queue.push(...picked);
      plan.length = 0;
    }
  }

  // Accounts run `concurrency` at a time, from the plan.
  let cursor = 0;
  async function lane() {
    while (cursor < plan.length && Date.now() < deadline) {
      if (queue.length === 0 && retry.length === 0) return;
      const entry = plan[cursor++];
      await runAccount(entry);
      if (salts > 0 && salts % 250 < 2) {
        console.log(`[salts] ${salts} salts, ${requests} requests, ${queue.length + retry.length} left`);
      }
    }
  }

  const shutdown = () => {
    console.log('[salts] interrupted, saving budget ledger');
    budget.save(true);
    health.save();
    process.exitCode = 130;
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  budget.countRun();
  budget.save(true);

  try {
    await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, plan.length)) }, lane));
  } finally {
    await new Promise((resolve) => out.end(resolve));
    budget.save(true);
  }

  // Several accounts going quiet behind one IP in the same run is an IP verdict.
  for (const [ipKey, tokenSet] of silentByIp) {
    if (health.detectIpThrottle(ipKey, [...tokenSet])) {
      console.log(`[health] ip ${ipKey} looks throttled: ${tokenSet.size} accounts went silent on it`);
    }
  }

  // An unknown account going quiet is weak evidence. Two of them behind the same
  // proxy, on a run where other lanes answered, is a proxy verdict.
  if (salts > 0) {
    for (const [proxy, count] of quietLanes) {
      if (count >= 2 && !((saltsByGateway.get(proxy) || 0) > 0)) {
        health.blockProxy(proxy, `${count} accounts answered nothing through it while other lanes did`, 6 * 36e5);
        console.log(`[health] proxy ${digest(proxy)} answered nothing for ${count} accounts, quarantined for 6h`);
      }
    }
  }

  const unresolved = new Set([...deferred, ...queue, ...retry]);
  for (const id of done) unresolved.delete(id);
  if (deferredOut) {
    fs.writeFileSync(deferredOut, unresolved.size ? [...unresolved].join('\n') + '\n' : '', 'utf8');
  }

  console.log(
    `[salts] done: ${salts} salts, ${requests} requests, ${accountsUsed} accounts used, ` +
    `${unresolved.size} unresolved, ${probesUsed} control probes`,
  );
  console.log(`[budget] after this run: ${budget.report(tokens, proxies)}`);
  console.log(`[health] ${health.saveAndReport()}`);
  if (canaryFailed) {
    console.log('[salts] stopped by the canary: the GC is not serving MatchDetails right now');
  }
  console.log(`[budget] ledger: ${stateFile}`);
  console.log(`[health] ledger: ${healthFile}`);
})().catch((err) => {
  console.error('[salts]', err.stack || err.message || err);
  process.exitCode = 1;
});
