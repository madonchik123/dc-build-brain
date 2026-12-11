
// Minimal Dota 2 GC client; MatchDetails responses provide replay salts.
'use strict';

const path = require('path');
const SteamUser = require('steam-user');
const protobuf = require('protobufjs');

const DOTA = 570;
const MSG = {
  ClientWelcome: 4004,
  ClientHello: 4006,
  MatchDetailsRequest: 7095,
  MatchDetailsResponse: 7096,
};

const root = new protobuf.Root().loadSync(
  path.join(__dirname, 'dota_gc.proto'),
  { keepCase: true },
);
const Hello = root.lookupType('CMsgClientHello');
const DetailsRequest = root.lookupType('CMsgGCMatchDetailsRequest');
const DetailsResponse = root.lookupType('CMsgGCMatchDetailsResponse');

class DotaGC {
  // options: { verbose: false } silences the per-message chatter, which is only
  // useful when a tool wants the summary and not every frame.
  constructor(proxy, label = 'gc', options = {}) {
    this.label = label;
    this.verbose = options.verbose !== false;
    this.user = new SteamUser(
      proxy
        ? { autoRelogin: true, httpProxy: proxy }
        : { autoRelogin: true },
    );
    this.ready = false;
    this.closed = false;
    this.waiting = new Map();
    this.helloTimer = null;
    this.welcomeTimer = null;
    this.onWelcome = null;

    this.user.on('receivedFromGC', (appid, type, payload) => {
      this.onMessage(appid, type, payload);
    });
    this.user.on('error', (err) => {
      console.error(`[${this.label}] Steam error:`, err?.message || err);
    });
    this.user.on('disconnected', (eresult, msg) => {
      console.log(`[${this.label}] disconnected:`, eresult, msg || '');
    });
  }

  connect(refreshToken) {
    if (this.closed) return Promise.reject(new Error('GC client is closed'));

    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(this.welcomeTimer);
        this.welcomeTimer = null;
        if (err) reject(err);
        else resolve();
      };

      this.onWelcome = () => {
        this.ready = true;
        if (this.helloTimer) clearInterval(this.helloTimer);
        this.helloTimer = null;
        if (this.verbose) console.log(`[${this.label}] ClientWelcome received`);
        finish();
      };

      this.welcomeTimer = setTimeout(() => {
        finish(new Error('no GC welcome after 90 s'));
      }, 90000);

      this.user.once('loggedOn', () => {
        if (this.closed) return finish(new Error('GC client closed during login'));
        if (this.verbose) console.log(`[${this.label}] logged on; starting Dota GC handshake`);
        this.user.gamesPlayed([DOTA]);

        const hello = Hello.encode({ engine: 1, client_session_need: 104 }).finish();
        const sendHello = () => {
          if (this.closed || this.ready) return;
          try {
            this.user.sendToGC(DOTA, MSG.ClientHello, {}, Buffer.from(hello));
          } catch (err) {
            console.error(`[${this.label}] ClientHello send error:`, err?.message || err);
          }
        };

        sendHello();
        this.helloTimer = setInterval(sendHello, 5000);
      });

      this.user.once('error', (err) => {
        if (!this.ready) finish(err);
      });

      try {
        this.user.logOn({ refreshToken });
      } catch (err) {
        finish(err);
      }
    });
  }

  onMessage(appid, type, payload) {
    if (appid !== DOTA) return;

    if (type === MSG.ClientWelcome) {
      if (this.onWelcome) this.onWelcome();
      return;
    }

    if (type !== MSG.MatchDetailsResponse) return;

    let msg;
    try {
      msg = DetailsResponse.toObject(DetailsResponse.decode(payload), {
        longs: String,
        enums: String,
        defaults: true,
      });
    } catch (err) {
      console.error(`[${this.label}] MatchDetails decode error:`, err?.message || err);
      return;
    }

    const id = msg.match?.match_id != null ? String(msg.match.match_id) : null;
    if (this.verbose) {
      console.log(
        `[${this.label}] MatchDetailsResponse result=${msg.result ?? 'missing'} match=${id ?? 'none'} salt=${Boolean(msg.match?.replay_salt)}`,
      );
    }

    // Only resolve the request whose exact match_id came back.
    // Never assign an ID-less or late response to another request.
    if (!id || !this.waiting.has(id)) return;

    const pending = this.waiting.get(id);
    this.waiting.delete(id);
    clearTimeout(pending.timer);
    pending.resolve(msg);
  }

  // A timeout does not invalidate the account.
  // The caller can continue with another match on this connection.
  matchDetails(matchId, timeoutMs = 20000) {
    const key = String(matchId);

    if (this.closed || !this.ready) return Promise.resolve(null);
    if (this.waiting.has(key)) return Promise.resolve(null);

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiting.delete(key);
        console.log(`[${this.label}] MatchDetails timeout: ${key}`);
        resolve(null);
      }, timeoutMs);

      this.waiting.set(key, { resolve, timer });

      try {
        const body = DetailsRequest.encode({ match_id: key }).finish();
        this.user.sendToGC(DOTA, MSG.MatchDetailsRequest, {}, Buffer.from(body));
      } catch (err) {
        clearTimeout(timer);
        this.waiting.delete(key);
        console.error(`[${this.label}] MatchDetails send error ${key}:`, err?.message || err);
        resolve(null);
      }
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;

    if (this.helloTimer) clearInterval(this.helloTimer);
    if (this.welcomeTimer) clearTimeout(this.welcomeTimer);
    this.helloTimer = null;
    this.welcomeTimer = null;

    for (const [id, pending] of this.waiting) {
      clearTimeout(pending.timer);
      pending.resolve(null);
      this.waiting.delete(id);
    }

    try {
      this.user.logOff();
    } catch (err) {
      console.error(`[${this.label}] logOff error:`, err?.message || err);
    }
  }
}

module.exports = { DotaGC };