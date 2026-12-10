// node salts.js <ids.txt> <out.jsonl> [--rate 1] [--per-account 50] [--per-proxy 250] [--minutes 240]
// Tokens: STEAM_REFRESH_TOKENS, else .refresh_tokens / .refresh_token.
// Proxies: STEAM_PROXIES, else .proxies. Account i stays on proxy i % proxy count.
'use strict';

const fs = require('fs');
const path = require('path');
const { DotaGC } = require('./gc');

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  if (i < 0 || process.argv[i + 1] == null) return fallback;
  const value = Number(process.argv[i + 1]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function stringArg(name, fallback = null) {
  const i = process.argv.indexOf(name);
  return i < 0 || process.argv[i + 1] == null ? fallback : process.argv[i + 1];
}

function lines(envName, files) {
  const env = process.env[envName];
  if (env) return env.split(/\s+/).filter(Boolean);

  const all = new Set();
  for (const file of files) {
    const p = path.join(__dirname, file);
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const MAX_ATTEMPTS_PER_MATCH = 3;

(async () => {
  const [idsFile, outFile] = process.argv.slice(2);
  if (!idsFile || !outFile) {
    throw new Error('usage: node salts.js <ids.txt> <out.jsonl>');
  }

  const perSecond = arg('--rate', 1);
  const perAccount = arg('--per-account', 50);
  const perProxy = arg('--per-proxy', 250);
  const deadline = Date.now() + arg('--minutes', 240) * 60000;
  const deferredOut = stringArg('--deferred-out');

  const tokens = lines('STEAM_REFRESH_TOKENS', ['.refresh_tokens', '.refresh_token']);
  if (tokens.length === 0) {
    throw new Error('no refresh token; run login.js or login_many.js first');
  }

  const proxies = lines('STEAM_PROXIES', ['.proxies']).map(proxyUrl);
  const lanes = Math.max(proxies.length, 1);

  const done = new Set();
  if (fs.existsSync(outFile)) {
    for (const line of fs.readFileSync(outFile, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line);
        // A row without a real salt is NOT complete.
        if (row.match_id != null && row.salt != null && String(row.salt) !== '' && String(row.salt) !== '0') {
          done.add(String(row.match_id));
        }
      } catch (err) {
        console.warn('[salts] ignoring malformed existing output row:', err.message);
      }
    }
  }

  const ids = [...new Set(
    fs.readFileSync(idsFile, 'utf8')
      .split(/\s+/)
      .filter((id) => /^\d+$/.test(id)),
  )];
  const queue = ids.filter((id) => !done.has(id));
  const attempts = new Map();
  const deferred = new Set();
  const inFlight = new Set();
  const attemptedByAccount = new Map();
  const total = queue.length;

  console.log(
    `[salts] ${total} to ask, ${done.size} already done, ${tokens.length} accounts, ${proxies.length} proxies`,
  );

  const out = fs.createWriteStream(outFile, { flags: 'a' });
  let salts = 0;
  let requests = 0;

  function retryLater(id, reason) {
    const count = (attempts.get(id) || 0) + 1;
    attempts.set(id, count);

    if (count < MAX_ATTEMPTS_PER_MATCH && !done.has(id)) {
      queue.push(id);
      console.log(`[salts] retry queued ${id} (${count}/${MAX_ATTEMPTS_PER_MATCH}): ${reason}`);
    } else {
      deferred.add(id);
      console.log(`[salts] deferred ${id} after ${count} attempts: ${reason}; eligible next workflow run`);
    }
  }

  function takeNext(accountKey) {
    const tried = attemptedByAccount.get(accountKey);
    const scan = queue.length;

    for (let i = 0; i < scan; i++) {
      const id = queue.shift();
      if (done.has(id)) continue;

      if (inFlight.has(id) || tried.has(id)) {
        // Keep it available for another account/connection.
        queue.push(id);
        continue;
      }

      if ((attempts.get(id) || 0) >= MAX_ATTEMPTS_PER_MATCH) {
        deferred.add(id);
        continue;
      }
      return id;
    }
    return null;
  }

  async function account(token, n, proxy, requestBudget) {
    const accountKey = `account-${n}`;
    const gc = new DotaGC(proxy, accountKey);
    const tried = new Set();
    attemptedByAccount.set(accountKey, tried);
    let usedRequests = 0;
    let gotSalts = 0;

    try {
      try {
        console.log(`[${accountKey}] connecting...`);
        await gc.connect(token);
        console.log(`[${accountKey}] connected to Dota GC`);
      } catch (err) {
        console.log(`[${accountKey}] connection failed: ${err.message}`);
        return { requests: 0, salts: 0 };
      }

      while (usedRequests < requestBudget && Date.now() < deadline) {
        const id = takeNext(accountKey);
        if (!id) break;

        tried.add(id);
        inFlight.add(id);
        usedRequests++;
        requests++;

        console.log(
          `[${accountKey}] requesting ${id} (${usedRequests}/${requestBudget})`,
        );

        const msg = await gc.matchDetails(id);
        inFlight.delete(id);

        const returnedId = msg?.match?.match_id != null
          ? String(msg.match.match_id)
          : null;
        const salt = msg?.match?.replay_salt;
        const valid = msg && Number(msg.result) === 1 && returnedId === id && salt != null && String(salt) !== '' && String(salt) !== '0';

        if (valid) {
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
          salts++;
          gotSalts++;
          console.log(`[${accountKey}] salt obtained for ${id} (${gotSalts} this account)`);
        } else {
          const reason = !msg
            ? 'timeout'
            : `result=${msg.result ?? 'missing'}, returned=${returnedId ?? 'no match id'}, salt=${Boolean(salt)}`;
          retryLater(id, reason);
        }

        if (salts > 0 && salts % 100 === 0) {
          console.log(`[salts] ${salts} salts obtained so far; ${requests} requests made`);
        }

        // Pace every request, including timeouts and unsuccessful responses.
        await sleep(1000 / perSecond);
      }
    } finally {
      gc.close();
    }

    console.log(`[${accountKey}] finished: ${gotSalts} salts from ${usedRequests} requests`);
    return { requests: usedRequests, salts: gotSalts };
  }

  async function lane(k) {
    let usedRequests = 0;
    let laneSalts = 0;

    for (let i = k; i < tokens.length; i += lanes) {
      if (usedRequests >= perProxy || Date.now() >= deadline) break;

      const budget = Math.min(perAccount, perProxy - usedRequests);
      const result = await account(tokens[i], i + 1, proxies[k], budget);
      usedRequests += result.requests;
      laneSalts += result.salts;
    }

    console.log(`[salts] lane ${k + 1}: ${laneSalts} salts, ${usedRequests} requests`);
  }

  try {
    await Promise.all(Array.from({ length: lanes }, (_, k) => lane(k)));
  } finally {
    await new Promise((resolve) => out.end(resolve));
  }

  // Include retry-limit failures and work left when the account/proxy budget
  // or time limit ran out. The workflow can replace these with fresh IDs.
  const unresolved = new Set([...deferred, ...queue]);

  if (deferredOut) {
    fs.writeFileSync(
      deferredOut,
      unresolved.size ? [...unresolved].join('\n') + '\n' : '',
      'utf8',
    );
  }

  console.log(
    `[salts] done: ${salts} salts, ${requests} requests, ${unresolved.size} unresolved for replacement/next run`,
  );
})().catch((err) => {
  console.error('[salts]', err.stack || err.message || err);
  process.exitCode = 1;
});