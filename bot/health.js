// Automatic fault attribution for the salt fetcher.
//
// Three things go wrong, and they look identical from the outside: a proxy that dies
// before login, a proxy that logs in and then blocks the GC, and an account that the
// GC has stopped answering. Guessing costs accounts. This module separates them using
// evidence that is already on hand, plus at most a couple of control requests.
//
// The decisive trick is the "answerable" set: a timeout only means something when some
// other account got a salt for that same match. If nobody could answer it, the match is
// the problem, not the lane.
//
//   proxy dead       login never completed                     -> quarantine the proxy
//   proxy gc block   login OK, no salt, control works direct    -> quarantine the proxy
//   account limited  salts, then silence, then direct silence   -> retry after UTC reset
//   account banned   no salt ever, on two different IPs        -> quarantine for a week
//   ip throttled     two accounts on one IP go quiet together  -> stop assigning accounts there
//
// Verdicts persist in a small JSON file (hashes only, no tokens or addresses) so the
// next run starts with what the last one learned.
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const digest = (value) => crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 12);
const now = () => Date.now();
const iso = (ms) => new Date(ms).toISOString();

// Until the next UTC midnight, when the GC's own counters reset.
function nextUtcMidnight() {
  const d = new Date();
  const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 5, 0);
  return next;
}

class Health {
  constructor(file, options = {}) {
    this.file = file || null;
    this.accountBanMs = options.accountBanMs ?? 7 * DAY;
    this.proxyDeadMs = options.proxyDeadMs ?? 6 * HOUR;
    this.proxyBlockMs = options.proxyBlockMs ?? 24 * HOUR;
    this.ipThrottleMs = options.ipThrottleMs ?? 6 * HOUR;
    this.verbose = options.verbose !== false;
    this.data = { version: 1, accounts: {}, proxies: {}, ips: {} };
    this.load();
  }

  load() {
    if (!this.file || !fs.existsSync(this.file)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (raw && typeof raw === 'object') {
        this.data = {
          version: 1,
          accounts: raw.accounts || {},
          proxies: raw.proxies || {},
          ips: raw.ips || {},
        };
      }
    } catch (err) {
      console.warn(`[health] unreadable, starting fresh: ${err.message}`);
    }
  }

  save() {
    if (!this.file) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 1), 'utf8');
      fs.renameSync(tmp, this.file);
    } catch (err) {
      console.warn(`[health] save failed: ${err.message}`);
    }
  }

  // ---- records -------------------------------------------------------------
  accountRecord(token) {
    const key = digest(token);
    if (!this.data.accounts[key]) {
      this.data.accounts[key] = {
        status: 'unknown', salts: 0, silences: 0, connFails: 0, runs: 0,
        lastSeen: null, lastOk: null, quarantinedUntil: null, evidence: '',
      };
    }
    return this.data.accounts[key];
  }

  proxyRecord(proxy) {
    if (!proxy) return null;
    const key = digest(proxy);
    if (!this.data.proxies[key]) {
      this.data.proxies[key] = {
        status: 'unknown', salts: 0, silences: 0, connFails: 0,
        lastSeen: null, lastOk: null, quarantinedUntil: null, evidence: '',
      };
    }
    return this.data.proxies[key];
  }

  ipRecord(ipKey) {
    if (!this.data.ips[ipKey]) {
      this.data.ips[ipKey] = { accounts: [], silences: 0, lastSeen: null, quarantinedUntil: null, evidence: '' };
    }
    return this.data.ips[ipKey];
  }

  // ---- usability -----------------------------------------------------------
  accountUsable(token) {
    const rec = this.accountRecord(token);
    return !rec.quarantinedUntil || Date.parse(rec.quarantinedUntil) <= now();
  }

  proxyUsable(proxy) {
    if (!proxy) return true;
    const rec = this.proxyRecord(proxy);
    return !rec.quarantinedUntil || Date.parse(rec.quarantinedUntil) <= now();
  }

  quarantineAccount(token, status, ms, evidence) {
    const rec = this.accountRecord(token);
    rec.status = status;
    rec.evidence = evidence;
    // Never shorten a longer verdict: a 3-hour proxy block must not cut a
    // 7-day ban down to an evening.
    rec.quarantinedUntil = iso(Math.max(Date.parse(rec.quarantinedUntil || 0) || 0, now() + ms));
    this.save();
    if (this.verbose) {
      console.log(`[health] account ${digest(token)} -> ${status} until ${rec.quarantinedUntil} (${evidence})`);
    }
  }

  quarantineProxy(proxy, status, ms, evidence) {
    const rec = this.proxyRecord(proxy);
    if (!rec) return;
    rec.status = status;
    rec.evidence = evidence;
    rec.quarantinedUntil = iso(Math.max(Date.parse(rec.quarantinedUntil || 0) || 0, now() + ms));
    this.save();
    if (this.verbose) console.log(`[health] proxy ${digest(proxy)} -> ${status} until ${rec.quarantinedUntil} (${evidence})`);
  }

  quarantineIp(ipKey, ms, evidence) {
    const rec = this.ipRecord(ipKey);
    rec.evidence = evidence;
    rec.quarantinedUntil = iso(Math.max(Date.parse(rec.quarantinedUntil || 0) || 0, now() + ms));
    this.save();
    if (this.verbose) console.log(`[health] ip ${ipKey} -> throttled until ${rec.quarantinedUntil} (${evidence})`);
  }

  ipUsable(ipKey) {
    const rec = this.data.ips[ipKey];
    return !rec || !rec.quarantinedUntil || Date.parse(rec.quarantinedUntil) <= now();
  }

  // ---- convenience verdicts ------------------------------------------------
  banAccount(token, evidence) {
    this.quarantineAccount(token, 'banned', this.accountBanMs, evidence);
  }

  // Rate limits lift when the GC resets its counters, so release at UTC midnight.
  limitAccount(token, evidence) {
    const ms = Math.max(60 * 1000, nextUtcMidnight() - now());
    this.quarantineAccount(token, 'rate_limited', ms, evidence);
  }

  blockProxy(proxy, evidence, ms = this.proxyBlockMs) {
    this.quarantineProxy(proxy, 'gc_blocked', ms, evidence);
  }

  killProxy(proxy, evidence) {
    this.quarantineProxy(proxy, 'dead', this.proxyDeadMs, evidence);
  }

  hadSaltsRecently(token, ms = DAY) {
    const rec = this.accountRecord(token);
    if (!rec.lastOk) return false;
    return now() - Date.parse(rec.lastOk) < ms;
  }

  // ---- evidence ------------------------------------------------------------
  noteSuccess(token, proxy, ipKey) {
    const rec = this.accountRecord(token);
    rec.status = 'ok';
    rec.salts += 1;
    rec.lastSeen = iso(now());
    rec.lastOk = iso(now());
    rec.quarantinedUntil = null;
    rec.evidence = '';

    const p = this.proxyRecord(proxy);
    if (p) {
      p.status = 'ok';
      p.salts += 1;
      p.lastSeen = iso(now());
      p.lastOk = iso(now());
      p.quarantinedUntil = null;
      p.evidence = '';
    }
    if (ipKey) this.ipRecord(ipKey).lastSeen = iso(now());
  }

  noteConnectFail(token, proxy, ipKey, message) {
    const rec = this.accountRecord(token);
    rec.connFails += 1;
    rec.lastSeen = iso(now());

    if (proxy) {
      const p = this.proxyRecord(proxy);
      p.connFails += 1;
      p.lastSeen = iso(now());
      p.evidence = message || 'login failed';
      if (p.connFails >= 2) {
        this.quarantineProxy(proxy, 'dead', this.proxyDeadMs, `login failed ${p.connFails}x: ${message || 'unknown'}`);
      }
    } else if (ipKey) {
      const ip = this.ipRecord(ipKey);
      ip.silences += 1;
      ip.lastSeen = iso(now());
    }
  }

  noteSilence(token, proxy, ipKey, count, hadSalts) {
    const rec = this.accountRecord(token);
    rec.silences += count;
    rec.lastSeen = iso(now());
    rec.runs += 1;

    const p = this.proxyRecord(proxy);
    if (p) {
      p.silences += count;
      p.lastSeen = iso(now());
    }
    if (ipKey && hadSalts) {
      const ip = this.ipRecord(ipKey);
      ip.silences += count;
      ip.lastSeen = iso(now());
      if (!ip.accounts.includes(digest(token))) ip.accounts.push(digest(token));
    }
  }

  // ---- the classifier ------------------------------------------------------
  // `evidence` is what the caller could establish:
  //   gateway: 'direct' | 'proxy'
  //   gotSalts: did this lane ever produce a salt
  //   answerableElsewhere: did another account answer at least one of the failures
  //   recentSalts: did this account answer anything in the last 24h
  classifyAccount(token, { gotSalts, answerableElsewhere, recentSalts, silentCount }) {
    const rec = this.accountRecord(token);

    // Nothing about the match is in doubt: the lane answered something.
    if (gotSalts) {
      return { status: 'rate_limited', retry: 'utc', reason: 'answered earlier, then stopped' };
    }
    // Nobody answered these matches, so this says nothing about the account.
    if (!answerableElsewhere) {
      return { status: 'unknown', retry: 'same-run', reason: 'no control could answer these matches either' };
    }
    // Answered fine at some point in the last day, silent now => throttle, not a ban.
    if (recentSalts) {
      return { status: 'rate_limited', retry: 'utc', reason: 'answered within 24h, throttled now' };
    }
    if (silentCount >= 3) {
      return { status: 'banned', retry: 'never', reason: `${silentCount} silent matches that control answered` };
    }
    return { status: 'suspect', retry: 'probe', reason: 'silent but thin evidence' };
  }

  // Two accounts going quiet on the same IP in one run is an IP signal, not two
  // account signals.
  detectIpThrottle(ipKey, silentAccounts) {
    const ip = this.ipRecord(ipKey);
    for (const token of silentAccounts) {
      const d = digest(token);
      if (!ip.accounts.includes(d)) ip.accounts.push(d);
    }
    if (ip.accounts.length >= 2 && silentAccounts.length >= 2) {
      this.quarantineIp(ipKey, this.ipThrottleMs, `${silentAccounts.length} accounts silent on this ip`);
      return true;
    }
    return false;
  }

  saveAndReport() {
    this.save();
    const counts = { ok: 0, banned: 0, rate_limited: 0, suspect: 0, unknown: 0 };
    for (const rec of Object.values(this.data.accounts)) counts[rec.status] = (counts[rec.status] || 0) + 1;
    const proxies = { ok: 0, dead: 0, gc_blocked: 0, unknown: 0 };
    for (const rec of Object.values(this.data.proxies)) proxies[rec.status] = (proxies[rec.status] || 0) + 1;
    const live = Object.entries(this.data.accounts)
      .filter(([, r]) => !r.quarantinedUntil || Date.parse(r.quarantinedUntil) <= now()).length;
    return (
      `accounts: ${counts.ok || 0} ok, ${counts.rate_limited || 0} limited, ` +
      `${counts.banned || 0} banned, ${counts.suspect || 0} suspect (${live} usable); ` +
      `proxies: ${proxies.ok || 0} ok, ${proxies.dead || 0} dead, ${proxies.gc_blocked || 0} gc-blocked`
    );
  }

  // One row per account, newest first, for the report script.
  table() {
    const rows = [];
    for (const [key, rec] of Object.entries(this.data.accounts)) {
      rows.push({
        key,
        status: rec.status,
        usable: !rec.quarantinedUntil || Date.parse(rec.quarantinedUntil) <= now(),
        salts: rec.salts,
        silences: rec.silences,
        connFails: rec.connFails,
        lastOk: rec.lastOk,
        quarantinedUntil: rec.quarantinedUntil,
        evidence: rec.evidence,
      });
    }
    return rows.sort((a, b) => String(b.lastOk || '').localeCompare(String(a.lastOk || '')));
  }
}

module.exports = { Health, digest, nextUtcMidnight };
