
const SteamUser = require("steam-user");
const SteamGC = require("steam-user");
const dota = require("./dota");

class DotaGC {
  constructor(proxy, label = "gc") {
    this.proxy = proxy;
    this.label = label;
    this.client = new SteamUser({ httpProxy: proxy || undefined });
    this.gc = null;
    this.waiting = new Map();
    this.welcome = false;
    this.closed = false;
    this.helloTimer = null;

    this.client.on("error", (err) => {
      console.error(`[${this.label}] Steam error:`, err?.message || err);
    });

    this.client.on("disconnected", (eresult, msg) => {
      console.log(`[${this.label}] disconnected:`, eresult, msg || "");
    });

    this.client.on("loggedOn", () => {
      console.log(`[${this.label}] logged on`);
      this.client.gamesPlayed([570]);
      this.startHello();
    });

    this.client.on("steamGuard", (domain, callback) => {
      console.error(`[${this.label}] Steam Guard required:`, domain || "");
      callback("");
    });

    this.client.on("receivedFromGC", (appid, msgType, payload) => {
      if (appid !== 570) return;

      console.log(
        `[${this.label}] GC message type=${msgType} bytes=${payload?.length || 0}`
      );

      try {
        const proto = this.client._handlers?.[appid];
        if (!proto) return;

        const header = msgType & 0x7fffffff;

        if (header === 9110) {
          this.welcome = true;
          console.log(`[${this.label}] ClientWelcome received`);
          return;
        }

        if (header !== 9098) return;

        const msg = dota.CMsgGCMatchDetailsResponse.decode(payload, {
          longs: String,
          enums: String,
          defaults: true,
        });

        const id = msg.match?.match_id
          ? String(msg.match.match_id)
          : undefined;

        console.log(
          `[${this.label}] MatchDetailsResponse result=${msg.result} match=${id || "none"} salt=${!!msg.match?.replay_salt}`
        );

        // Never assign an ID-less response to an arbitrary pending request.
        // A late response could otherwise be mistaken for another match.
        const key = id && this.waiting.has(id) ? id : undefined;

        if (key) {
          const pending = this.waiting.get(key);
          this.waiting.delete(key);
          clearTimeout(pending.timer);
          pending.resolve(msg);
        }
      } catch (err) {
        console.error(`[${this.label}] GC decode error:`, err?.message || err);
      }
    });
  }

  startHello() {
    if (this.helloTimer) clearInterval(this.helloTimer);

    const sendHello = () => {
      if (this.closed || this.welcome) return;

      try {
        this.client.sendToGC(
          570,
          4006,
          {},
          Buffer.alloc(0)
        );
      } catch (err) {
        console.error(`[${this.label}] ClientHello error:`, err?.message || err);
      }
    };

    sendHello();
    this.helloTimer = setInterval(sendHello, 5000);
  }

  async connect(refreshToken) {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error(`[${this.label}] ClientWelcome timeout`));
      }, 90000);

      const onWelcome = () => {
        if (!this.welcome) return;
        clearTimeout(timeout);
        clearInterval(this.helloTimer);
        this.helloTimer = null;
        resolve();
      };

      const interval = setInterval(() => {
        if (this.welcome) {
          clearInterval(interval);
          onWelcome();
        }
      }, 250);

      this.client.logOn({
        refreshToken,
      });
    });
  }

  matchDetails(matchId, timeoutMs = 20000) {
    const id = String(matchId);

    if (this.closed) {
      return Promise.resolve(null);
    }

    if (this.waiting.has(id)) {
      return Promise.resolve(null);
    }

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        console.log(`[${this.label}] MatchDetails timeout: ${id}`);
        resolve(null);
      }, timeoutMs);

      this.waiting.set(id, { resolve, timer });

      try {
        this.client.sendToGC(
          570,
          9097,
          {},
          dota.CMsgGCMatchDetailsRequest.encode({
            match_id: id,
          }).finish()
        );
      } catch (err) {
        clearTimeout(timer);
        this.waiting.delete(id);
        console.error(
          `[${this.label}] MatchDetails send error ${id}:`,
          err?.message || err
        );
        resolve(null);
      }
    });
  }

  close() {
    this.closed = true;

    if (this.helloTimer) {
      clearInterval(this.helloTimer);
      this.helloTimer = null;
    }

    for (const [id, pending] of this.waiting) {
      clearTimeout(pending.timer);
      pending.resolve(null);
      this.waiting.delete(id);
    }

    try {
      this.client.logOff();
    } catch {}
  }
}

module.exports = DotaGC;