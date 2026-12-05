// minimal Dota 2 GC client; match details carry the replay salt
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

// keepCase: field names stay as in the .proto (match_id, not matchId)
const root = new protobuf.Root().loadSync(path.join(__dirname, 'dota_gc.proto'), { keepCase: true });
const Hello = root.lookupType('CMsgClientHello');
const DetailsRequest = root.lookupType('CMsgGCMatchDetailsRequest');
const DetailsResponse = root.lookupType('CMsgGCMatchDetailsResponse');

class DotaGC {
	// proxy: "http://user:pass@host:port", or nothing for a direct connection
	constructor(proxy) {
		this.user = new SteamUser(proxy ? { autoRelogin: true, httpProxy: proxy } : { autoRelogin: true });
		this.ready = false;
		this.waiting = new Map(); // match id -> resolve, the GC answers one request at a time per id
		this.user.on('receivedFromGC', (appid, type, payload) => this.onMessage(appid, type, payload));
		this.user.on('error', (err) => console.error('[gc] steam error:', err.message));
	}

	// the hello has to be repeated until the GC answers with a welcome
	connect(refreshToken) {
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error('no GC welcome after 90 s')), 90000);
			this.onWelcome = () => {
				clearTimeout(timer);
				clearInterval(this.helloTimer);
				resolve();
			};
			this.user.once('loggedOn', () => {
				this.user.gamesPlayed([DOTA]);
				const hello = Hello.encode({ engine: 1, client_session_need: 104 }).finish();
				const send = () => this.user.sendToGC(DOTA, MSG.ClientHello, {}, Buffer.from(hello));
				send();
				this.helloTimer = setInterval(send, 5000);
			});
			this.user.logOn({ refreshToken });
		});
	}

	onMessage(appid, type, payload) {
		if (appid !== DOTA) return;
		if (type === MSG.ClientWelcome) {
			this.ready = true;
			if (this.onWelcome) this.onWelcome();
		} else if (type === MSG.MatchDetailsResponse) {
			const msg = DetailsResponse.toObject(DetailsResponse.decode(payload), { longs: String });
			const id = msg.match && msg.match.match_id;
			// unknown or private matches come back without a match id; give them to the oldest waiter
			const key = id && this.waiting.has(id) ? id : this.waiting.keys().next().value;
			const resolve = this.waiting.get(key);
			if (resolve) {
				this.waiting.delete(key);
				resolve(msg);
			}
		}
	}

	// keep one request in flight, or answers without a match id are ambiguous
	matchDetails(matchId, timeoutMs = 15000) {
		const key = String(matchId);
		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				this.waiting.delete(key);
				resolve(null);
			}, timeoutMs);
			this.waiting.set(key, (msg) => {
				clearTimeout(timer);
				resolve(msg);
			});
			const body = DetailsRequest.encode({ match_id: key }).finish();
			this.user.sendToGC(DOTA, MSG.MatchDetailsRequest, {}, Buffer.from(body));
		});
	}

	close() {
		this.user.logOff();
	}
}

module.exports = { DotaGC };
