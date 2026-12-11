// Daily request budget shared by accounts and proxy IPs.
//
// Two ceilings per UTC day, because the Dota GC throttles both:
//   account  ~100 MatchDetails requests, then it goes silent
//   IP       ~500 MatchDetails requests, then every account on it goes quiet
//
// The ledger is a JSON file that survives between runs (in CI it lives on the
// dc-brain-data branch). Everything is keyed by a 12-hex SHA-256, so the file never
// contains a refresh token or a proxy address and is safe to commit in public.
//
// Counters roll over at UTC midnight; lifetime totals are kept for reporting.
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const today = () => new Date().toISOString().slice(0, 10);
const digest = (value) => crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 12);

class Budget {
  constructor(file, options = {}) {
    this.file = file || null;
    this.accountDaily = options.accountDaily ?? 100;
    this.ipDaily = options.ipDaily ?? 500;
    this.accountsPerIp = options.accountsPerIp ?? 4;
    // Identity used for a request that does not go through a proxy. A static address
    // (a home line, a rented box) must keep the default 'direct' so the daily total is
    // shared by every run. Rotating cloud runners can pass a per-run key instead.
    this.directKey = options.directKey || 'direct';
    this.dirty = false;
    this.savedAt = 0;

    this.data = {
      date: today(),
      accounts: {},   // accountHash -> requests today
      ips: {},        // ipHash -> requests today
      ipAccounts: {}, // ipHash -> [accountHash] seen today
      lifetime: { requests: 0, salts: 0, runs: 0 },
      history: {},    // date -> requests (last 14 days, for the report)
    };
    this.load();
  }

  load() {
    if (!this.file || !fs.existsSync(this.file)) return;
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (err) {
      console.warn(`[budget] unreadable ledger, starting fresh: ${err.message}`);
      return;
    }
    if (!raw || typeof raw !== 'object') return;

    const lifetime = raw.lifetime && typeof raw.lifetime === 'object' ? raw.lifetime : {};
    const history = raw.history && typeof raw.history === 'object' ? raw.history : {};
    this.data.lifetime = { ...this.data.lifetime, ...lifetime };
    this.data.history = { ...history };

    if (raw.date === today()) {
      this.data.accounts = raw.accounts || {};
      this.data.ips = raw.ips || {};
      this.data.ipAccounts = raw.ipAccounts || {};
    } else {
      // New UTC day: yesterday's counters are dead weight, the totals are not.
      if (raw.date && raw.accounts) {
        const spent = Object.values(raw.accounts).reduce((sum, n) => sum + (Number(n) || 0), 0);
        if (spent > 0) this.data.history[raw.date] = spent;
      }
      console.log(`[budget] ledger is for ${raw.date || 'unknown'}, rolling over to ${today()}`);
    }
  }

  accountId(token) {
    return digest(token);
  }

  ipId(proxy) {
    return proxy ? digest(proxy) : this.directKey;
  }

  usedByAccount(token) {
    return this.data.accounts[this.accountId(token)] || 0;
  }

  usedByIp(proxy) {
    return this.data.ips[this.ipId(proxy)] || 0;
  }

  accountLeft(token) {
    return Math.max(0, this.accountDaily - this.usedByAccount(token));
  }

  ipLeft(proxy) {
    return Math.max(0, this.ipDaily - this.usedByIp(proxy));
  }

  // How many distinct accounts this IP has already carried today.
  accountsOnIp(proxy) {
    const list = this.data.ipAccounts[this.ipId(proxy)];
    return Array.isArray(list) ? list.length : 0;
  }

  // An IP may take a new account only while it has slots left. An IP that already
  // knows the account does not consume another slot.
  ipAcceptsAccount(proxy, token) {
    const id = this.ipId(proxy);
    const list = this.data.ipAccounts[id] || [];
    if (list.includes(this.accountId(token))) return true;
    return list.length < this.accountsPerIp;
  }

  canSpend(token, proxy, count = 1) {
    return this.accountLeft(token) >= count && this.ipLeft(proxy) >= count;
  }

  // Charge one request to both an account and an IP. Returns false when a limit
  // would be broken, so callers stop instead of drifting over the line.
  spend(token, proxy, count = 1) {
    if (!this.canSpend(token, proxy, count)) return false;
    const accountKey = this.accountId(token);
    const ipKey = this.ipId(proxy);

    this.data.accounts[accountKey] = (this.data.accounts[accountKey] || 0) + count;
    this.data.ips[ipKey] = (this.data.ips[ipKey] || 0) + count;
    if (!this.data.ipAccounts[ipKey]) this.data.ipAccounts[ipKey] = [];
    if (!this.data.ipAccounts[ipKey].includes(accountKey)) this.data.ipAccounts[ipKey].push(accountKey);

    this.data.lifetime.requests += count;
    this.dirty = true;
    return true;
  }

  addSalt(count = 1) {
    this.data.lifetime.salts += count;
    this.dirty = true;
  }

  countRun() {
    this.data.lifetime.runs += 1;
    this.dirty = true;
  }

  // Written atomically: a cancelled run must never leave a half-written ledger,
  // because losing it means the next run re-spends the whole day's budget.
  save(force = false) {
    if (!this.file) return;
    if (!this.dirty && !force) return;
    const now = Date.now();
    if (!force && now - this.savedAt < 400) return;
    this.savedAt = now;

    this.data.date = today();
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 1), 'utf8');
      fs.renameSync(tmp, this.file);
      this.dirty = false;
    } catch (err) {
      console.warn(`[budget] save failed: ${err.message}`);
    }
  }

  // One-line report for the run header.
  report(accounts, proxies) {
    const accountRoom = accounts.reduce((sum, t) => sum + this.accountLeft(t), 0);
    const ipRoom = proxies.length
      ? proxies.reduce((sum, p) => sum + Math.min(this.ipLeft(p), this.accountDaily), 0)
      : Math.min(this.ipLeft(null), this.accountDaily);
    return (
      `${this.data.date}: account budget ${this.accountDaily}/day, ip budget ${this.ipDaily}/day, ` +
      `${this.accountsPerIp} accounts/ip; room left ~${accountRoom} requests by account, ` +
      `~${ipRoom} by ip; ${accounts.length} accounts, ${proxies.length || 'direct'} ips`
    );
  }
}

module.exports = { Budget, today, digest };
