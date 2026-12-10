
const fs = require("fs");
const path = require("path");
const DotaGC = require("./gc");

const idsFile = process.argv[2] || "../ids.txt";
const outputFile = process.argv[3] || "../salts.jsonl";

const rateArg = process.argv.indexOf("--rate");
const perAccountArg = process.argv.indexOf("--per-account");
const perProxyArg = process.argv.indexOf("--per-proxy");
const minutesArg = process.argv.indexOf("--minutes");

const perSecond = rateArg >= 0 ? Number(process.argv[rateArg + 1]) : 1;
const perAccount = perAccountArg >= 0 ? Number(process.argv[perAccountArg + 1]) : 50;
const perProxy = perProxyArg >= 0 ? Number(process.argv[perProxyArg + 1]) : 300;
const minutes = minutesArg >= 0 ? Number(process.argv[minutesArg + 1]) : 240;

const maxAttempts = 3;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readLines(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function readTokens() {
  const tokenFile = path.join(__dirname, ".refresh_token");
  const proxyFile = path.join(__dirname, ".proxies");

  const tokens = readLines(tokenFile);
  const proxies = readLines(proxyFile);

  return tokens.map((token, index) => ({
    token,
    proxy: proxies.length ? proxies[index % proxies.length] : undefined,
    index,
  }));
}

function readCompleted() {
  const completed = new Set();

  for (const line of readLines(outputFile)) {
    try {
      const row = JSON.parse(line);
      if (row.match_id && row.salt) {
        completed.add(String(row.match_id));
      }
    } catch {}
  }

  return completed;
}

function appendSalt(matchId, salt, extra = {}) {
  fs.appendFileSync(
    outputFile,
    JSON.stringify({
      match_id: String(matchId),
      salt: String(salt),
      ...extra,
    }) + "\n"
  );
}

async function main() {
  const ids = [...new Set(readLines(idsFile).map(String))];
  const completed = readCompleted();
  const accounts = readTokens();

  const queue = ids.filter((id) => !completed.has(id));
  const attempts = new Map();

  console.log(
    `[salts] ${queue.length} to ask, ${completed.size} already done, ${accounts.length} accounts, ${new Set(accounts.map((a) => a.proxy).filter(Boolean)).size} proxies`
  );

  function retryLater(id, reason) {
    const count = (attempts.get(id) || 0) + 1;
    attempts.set(id, count);

    if (count < maxAttempts) {
      queue.push(id);
      console.log(`[salts] retry ${id} (${count}/${maxAttempts}): ${reason}`);
    } else {
      console.log(`[salts] deferred ${id} after ${count} attempts: ${reason}`);
    }
  }

  function takeNext(attemptedHere) {
    while (queue.length) {
      const id = queue.shift();

      if (completed.has(id)) continue;
      if (attemptedHere.has(id)) continue;
      if ((attempts.get(id) || 0) >= maxAttempts) continue;

      return id;
    }

    return null;
  }

  let totalSalts = 0;
  let totalRequests = 0;
  const started = Date.now();
  const deadline = started + minutes * 60 * 1000;

  for (const account of accounts) {
    if (!queue.length || Date.now() >= deadline) break;

    const label = `account-${account.index + 1}`;
    const gc = new DotaGC(account.proxy, label);
    const attemptedHere = new Set();

    let accountSalts = 0;
    let accountRequests = 0;

    try {
      console.log(`[${label}] connecting...`);
      await gc.connect(account.token);
      console.log(`[${label}] connected`);

      while (
        accountRequests < perAccount &&
        Date.now() < deadline
      ) {
        const id = takeNext(attemptedHere);
        if (!id) break;

        attemptedHere.add(id);
        accountRequests++;
        totalRequests++;

        console.log(
          `[${label}] requesting ${id} (${accountRequests}/${perAccount})`
        );

        const msg = await gc.matchDetails(id);

        if (
          msg &&
          Number(msg.result) === 1 &&
          msg.match &&
          msg.match.replay_salt
        ) {
          const salt = String(msg.match.replay_salt);

          appendSalt(id, salt);
          completed.add(id);

          totalSalts++;
          accountSalts++;

          console.log(
            `[${label}] salt obtained for ${id} (${accountSalts} salts)`
          );
        } else {
          retryLater(
            id,
            msg ? `result=${msg.result}, no replay salt` : "timeout"
          );
        }

        await sleep(Math.max(0, 1000 / Math.max(perSecond, 0.01)));
      }
    } catch (err) {
      console.error(`[${label}] error:`, err?.message || err);
    } finally {
      gc.close();
    }

    console.log(
      `[${label}] finished: ${accountSalts} salts, ${accountRequests} requests`
    );
  }

  console.log(
    `[salts] done: ${totalSalts} salts, ${totalRequests} requests, ${queue.length} queued for a later run`
  );
}

main().catch((err) => {
  console.error("[salts] fatal:", err);
  process.exitCode = 1;
});