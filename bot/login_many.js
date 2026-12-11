//   node login_many.js <accounts.txt> [--conc 5] [--proxies] [--login-rate 2]
//                       [--timeout 90] [--delay 0] [--retries 3]
//
// Logs each account in, grants the free Dota 2 license (app 570) if it is missing,
// and keeps the refresh token in .tokens.json. .refresh_tokens is rewritten from it,
// one token per line, for salts.js and the CI secrets.
//
// accounts.txt: one "login:password" or "login----password----mail----mail password"
// per line; lines of dashes are skipped. Accounts already in .tokens.json are skipped,
// so a run can be stopped and started again.
//
// --proxies spreads the logins over .proxies / STEAM_PROXIES*, one lane per proxy, so
// Steam sees each login from a different address. A login that fails through a proxy
// is retried through the next one before the account is blamed. Login is far more
// tolerant than the Dota GC: a proxy that is useless for MatchDetails still carries a
// Steam login fine.
//
// Steam Guard: these autoreg accounts do not have it, and a fresh login returns a
// refresh token before Steam even asks. An account that does ask gets reported in
// .login_failures.json and is skipped, never retried forever.
'use strict';

const fs = require('fs');
const path = require('path');
const SteamUser = require('steam-user');

const DOTA = 570;
const STORE = path.join(__dirname, '.tokens.json');
const TOKENS = path.join(__dirname, '.refresh_tokens');
const FAILURES = path.join(__dirname, '.login_failures.json');

// Errors that mean "this account will never work", not "try again".
const PERMANENT = new Set([
  'InvalidPassword', 'AccountNotFound', 'AccountDisabled', 'AccountBanned',
  'Suspended', 'AccountLoginDeniedNeedTwoFactor', 'AccountLoginDeniedNeedEmail',
  'AccountLoginDeniedNeedCaptcha', 'AccountLoginDeniedPassword',
  'AccountLoginDeniedThrottle', 'LoggedInElsewhere',
]);
const TRANSIENT = /RateLimit|Timeout|TryAnotherCM|ServiceUnavailable|Busy|NoConnection|EPIPE|ECONNRESET|socket hang up|Proxy/i;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  if (i < 0 || process.argv[i + 1] == null) return fallback;
  const n = Number(process.argv[i + 1]);
  return Number.isFinite(n) ? n : fallback;
}
function flag(name) {
  return process.argv.includes(name);
}
function stringArg(name, fallback = null) {
  const i = process.argv.indexOf(name);
  return i < 0 || process.argv[i + 1] == null ? fallback : process.argv[i + 1];
}

function loadJson(file, fallback) {
  try {
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback;
  } catch {
    return fallback;
  }
}
function writeJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 1), { mode: 0o600 });
}

function saveStore(store) {
  writeJson(STORE, store);
  const lines = Object.values(store).map((row) => row.token).filter(Boolean);
  fs.writeFileSync(TOKENS, lines.join('\n') + '\n', { mode: 0o600 });
}

// "host:port:user:pass" -> "http://user:pass@host:port"
function proxyUrl(line) {
  if (line.includes('://')) return line;
  const [host, port, user, pass] = line.split(':');
  return user
    ? `http://${encodeURIComponent(user)}:${encodeURIComponent(pass || '')}@${host}:${port}`
    : `http://${host}:${port}`;
}

function envValues(prefix) {
  const out = [];
  for (const [key, value] of Object.entries(process.env)) {
    if ((key === prefix || new RegExp(`^${prefix}_\\d+$`).test(key)) && value) out.push(value);
  }
  return out.join('\n').split(/\s+/).filter(Boolean);
}

// A proxy that cannot CONNECT to the Steam CM host costs 90 s per attempt inside
// steam-user. Four seconds of TCP here removes it from the pool instead.
function canReachSteam(proxy) {
  const net = require('net');
  let host;
  let port;
  let auth = null;
  try {
    const u = new URL(proxy);
    host = u.hostname;
    port = Number(u.port || 80);
    if (u.username) {
      auth = Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password || '')}`).toString('base64');
    }
  } catch {
    return Promise.resolve(false);
  }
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
    const timer = setTimeout(() => done(false), 8000);
    sock.once('connect', () => {
      // Authenticated proxies answer 407 to a bare CONNECT, so send the header.
      sock.write(
        'CONNECT cm0.steampowered.com:443 HTTP/1.1\r\nHost: cm0.steampowered.com:443\r\n' +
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

async function screenProxies(proxies) {
  if (!proxies.length) return proxies;
  const checks = await Promise.all(proxies.map((p) => canReachSteam(p)));
  const live = proxies.filter((_, i) => checks[i]);
  console.log(`proxies: ${live.length}/${proxies.length} can reach the Steam CM, ${proxies.length - live.length} dropped`);
  return live;
}

function loadProxies() {
  const explicit = stringArg('--proxies-file');
  const lines = explicit
    ? fs.readFileSync(path.join(__dirname, explicit), 'utf8').split(/\s+/).filter(Boolean)
    : (envValues('STEAM_PROXIES').length
      ? envValues('STEAM_PROXIES')
      : (fs.existsSync(path.join(__dirname, '.proxies'))
        ? fs.readFileSync(path.join(__dirname, '.proxies'), 'utf8').split(/\s+/).filter(Boolean)
        : []));
  return [...new Set(lines.map(proxyUrl))];
}

// One login attempt. Resolves with the refresh token as soon as Steam hands it over;
// the Dota 2 license is requested in parallel and reported alongside, but a license
// hiccup never throws away a good token.
function login(accountName, password, proxy, timeoutMs) {
  return new Promise((resolve, reject) => {
    const options = { autoRelogin: false };
    if (proxy) options.httpProxy = proxy;
    const user = new SteamUser(options);

    let token = null;
    let licensed = null;
    let settled = false;

    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      user.removeAllListeners();
      user.on('error', () => {});
      try { user.logOff(); } catch {}
      if (err) reject(err);
      else resolve({ token, licensed });
    };

    const timer = setTimeout(() => {
      if (token) return finish();
      finish(new Error('timed out'));
    }, timeoutMs);

    user.on('refreshToken', (t) => {
      token = t;
      // A token is all .refresh_tokens needs; stop waiting once we have it and the
      // license request has had its chance.
      if (licensed !== null) finish();
      else setTimeout(() => { if (!settled) finish(); }, 4000);
    });

    user.on('error', (err) => finish(err));

    user.on('loggedOn', () => {
      user.requestFreeLicense([DOTA], (err, packages, apps) => {
        if (err) licensed = `license error: ${err.message}`;
        else licensed = (apps || []).includes(DOTA) ? 'added' : 'already owned';
        if (token) finish();
      });
    });

    user.on('steamGuard', () => finish(new Error('AccountLoginDeniedNeedEmail')));
    user.on('steamGuardMachineToken', () => {});

    try {
      user.logOn({ accountName, password });
    } catch (err) {
      finish(err);
    }
  });
}

(async () => {
  const file = process.argv[2];
  if (!file || file.startsWith('--')) throw new Error('usage: node login_many.js <accounts.txt> [--conc 5] [--proxies]');

  const conc = Math.max(1, arg('--conc', 5));
  const retries = Math.max(0, arg('--retries', 3));
  const timeoutMs = Math.max(15000, arg('--timeout', 60) * 1000);
  const delayMs = Math.max(0, arg('--delay', 0) * 1000);
  const loginRate = Math.max(0, arg('--login-rate', 2));
  const useProxies = flag('--proxies') || flag('--use-proxies');
  let proxies = useProxies ? loadProxies() : [];
  if (useProxies && !proxies.length) console.log('no proxies found, logging in direct');
  if (proxies.length && !flag('--no-screen')) proxies = await screenProxies(proxies);

  const accounts = fs.readFileSync(file, 'utf8').split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#') && !/^-+$/.test(l))
    .map((line) => {
      if (line.includes('----')) {
        const [name, password] = line.split('----');
        return name && password ? { name: name.trim(), password: password.trim() } : null;
      }
      const at = line.indexOf(':');
      return at > 0 ? { name: line.slice(0, at).trim(), password: line.slice(at + 1).trim() } : null;
    })
    .filter(Boolean);

  const store = loadJson(STORE, {});
  const failures = loadJson(FAILURES, {});

  const pending = accounts.filter(({ name }) => {
    if (store[name]?.token) return false;
    const fail = failures[name];
    if (fail && fail.permanent && (fail.attempts || 1) >= 3) return false;
    return true;
  }).slice(0, arg('--limit', 0) || undefined);

  console.log(
    `${accounts.length} accounts, ${accounts.length - pending.length} already done or permanently failed, ` +
    `${pending.length} to log in; concurrency ${conc}, ${proxies.length || 'no'} proxies, ` +
    `${loginRate ? `${loginRate}/s login gate` : 'no login gate'}`,
  );
  if (!pending.length) {
    console.log(`nothing to do; ${Object.keys(store).length} tokens in ${path.basename(TOKENS)}`);
    process.exit(0);
  }

  let ok = 0;
  let failed = 0;
  let cursor = 0;
  let gate = Date.now();
  async function paceLogin() {
    if (!loginRate) return;
    const now = Date.now();
    const at = Math.max(now, gate);
    gate = at + 1000 / loginRate;
    if (at > now) await sleep(at - now);
  }

  async function lane(laneIndex) {
    while (true) {
      const index = cursor++;
      if (index >= pending.length) return;
      const { name, password } = pending[index];

      let lastErr = null;
      let licensed = null;
      for (let attempt = 0; attempt <= retries; attempt++) {
        // Each attempt uses a different proxy, so a dead one costs nothing.
        const proxy = proxies.length ? proxies[(laneIndex + attempt) % proxies.length] : null;
        await paceLogin();
        try {
          const result = await login(name, password, proxy, timeoutMs);
          licensed = result.licensed;
          store[name] = {
            token: result.token,
            at: new Date().toISOString(),
            licensed,
            proxy: proxy ? 'yes' : 'direct',
          };
          saveStore(store);
          delete failures[name];
          writeJson(FAILURES, failures);
          ok++;
          console.log(`[${ok + failed}/${pending.length}] ${name}: token saved, Dota 2 ${licensed}${proxy ? ' (proxy)' : ''}`);
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          const message = err?.message || String(err);
          if (PERMANENT.has(message)) break;
          if (!TRANSIENT.test(message) && attempt >= 1) break;
          const wait = /RateLimit|Throttle/i.test(message) ? 60000 : 2000 * (attempt + 1);
          if (attempt < retries) await sleep(wait);
        }
      }

      if (lastErr) {
        failed++;
        const message = lastErr?.message || String(lastErr);
        const entry = failures[name] || { attempts: 0 };
        entry.attempts = (entry.attempts || 0) + 1;
        entry.reason = message;
        entry.permanent = PERMANENT.has(message);
        entry.at = new Date().toISOString();
        failures[name] = entry;
        writeJson(FAILURES, failures);
        console.log(`[${ok + failed}/${pending.length}] ${name}: ${message}${entry.permanent ? ' (permanent)' : ''}`);
      }

      if (delayMs) await sleep(delayMs);
    }
  }

  const started = Date.now();
  await Promise.all(Array.from({ length: Math.min(conc, pending.length) }, (_, i) => lane(i)));
  const secs = ((Date.now() - started) / 1000).toFixed(0);

  saveStore(store);
  console.log(
    `done in ${secs}s: ${ok} new, ${failed} failed, ` +
    `${Object.keys(store).length} tokens in ${path.basename(TOKENS)}`,
  );
  if (failed) console.log(`see ${path.basename(FAILURES)} for reasons`);
  process.exit(0);
})().catch((err) => {
  console.error('[login_many]', err.stack || err.message);
  process.exit(1);
});
