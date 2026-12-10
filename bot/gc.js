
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

const root = new protobuf.Root().loadSync(
	path.join(__dirname, 'dota_gc.proto'),
	{ keepCase: true },
);

const Hello = root.lookupType('CMsgClientHello');
const DetailsRequest = root.lookupType('CMsgGCMatchDetailsRequest');
const DetailsResponse = root.lookupType('CMsgGCMatchDetailsResponse');

class DotaGC {
	constructor(proxy, label = '?') {
		this.label = label;
		this.user = new SteamUser(
			proxy
				? { autoRelogin: true, httpProxy: proxy }
				: { autoRelogin: true },
		);

		this.ready = false;
		this.waiting = new Map();
		this.helloTimer = null;
		this.closed = false;

		this.user.on('receivedFromGC', (appid, type, payload) => {
			console.log(
				`[gc account ${this.label}] received app=${appid} type=${type} bytes=${payload?.length ?? 0}`,
			);
			this.onMessage(appid, type, payload);
		});

		this.user.on('error', (err) => {
			console.error(
				`[gc account ${this.label}] Steam error:`,
				err.eresult ?? '',
				err.message,
			);
		});

		this.user.on('disconnected', (eresult, msg) => {
			console.error(
				`[gc account ${this.label}] disconnected:`,
				eresult,
				msg ?? '',
			);
		});

		this.user.on('loggedOn', (details) => {
			console.log(
				`[gc account ${this.label}] logged on`,
				details?.eresult ?? '',
			);
		});

		this.user.on('steamGuard', () => {
			console.error(
				`[gc account ${this.label}] Steam Guard challenge requested`,
			);
		});
	}

	connect(refreshToken) {
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				reject(new Error('no GC welcome after 90 seconds'));
			}, 90000);

			const fail = (err) => {
				clearTimeout(timer);
				clearInterval(this.helloTimer);
				this.helloTimer = null;
				reject(err);
			};

			this.onWelcome = () => {
				clearTimeout(timer);
				clearInterval(this.helloTimer);
				this.helloTimer = null;

				console.log(
					`[gc account ${this.label}] GC connection ready`,
				);

				resolve();
			};

			this.user.once('loggedOn', () => {
				this.user.gamesPlayed([DOTA]);

				const hello = Hello.encode({
					engine: 1,
					client_session_need: 104,
				}).finish();

				const send = () => {
					if (this.closed) return;

					try {
						this.user.sendToGC(
							DOTA,
							MSG.ClientHello,
							{},
							Buffer.from(hello),
						);
					} catch (err) {
						console.error(
							`[gc account ${this.label}] ClientHello error:`,
							err.message,
						);
					}
				};

				send();
				this.helloTimer = setInterval(send, 5000);
			});

			this.user.logOn({ refreshToken });
		});
	}

	onMessage(appid, type, payload) {
		if (appid !== DOTA) return;

		if (type === MSG.ClientWelcome) {
			console.log(
				`[gc account ${this.label}] received ClientWelcome`,
			);

			this.ready = true;

			if (this.onWelcome) {
				const callback = this.onWelcome;
				this.onWelcome = null;
				callback();
			}

			return;
		}

		if (type !== MSG.MatchDetailsResponse) return;

		let msg;

		try {
			msg = DetailsResponse.toObject(
				DetailsResponse.decode(payload),
				{ longs: String },
			);
		} catch (err) {
			console.error(
				`[gc account ${this.label}] failed to decode match response:`,
				err.message,
			);
			return;
		}

		const id = msg.match?.match_id != null
			? String(msg.match.match_id)
			: undefined;

		console.log(
			`[gc account ${this.label}] match-details response result=${msg.result ?? 'missing'} match_id=${id ?? 'none'} has_match=${Boolean(msg.match)} salt=${Boolean(msg.match?.replay_salt)}`,
		);

		// A response with an ID must match that exact request.
		// ID-less responses can only be assigned when exactly one request
		// is pending on this connection.
		const key = id
			? (this.waiting.has(id) ? id : undefined)
			: (this.waiting.size === 1
				? this.waiting.keys().next().value
				: undefined);

		if (key === undefined) {
			console.warn(
				`[gc account ${this.label}] unmatched match-details response`,
			);
			return;
		}

		const resolve = this.waiting.get(key);

		if (resolve) {
			this.waiting.delete(key);
			resolve(msg);
		}
	}

	matchDetails(matchId, timeoutMs = 15000) {
		const key = String(matchId);

		if (!this.ready || this.closed) {
			return Promise.resolve(null);
		}

		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				this.waiting.delete(key);

				console.error(
					`[gc account ${this.label}] match-details timeout for ${key} after ${timeoutMs}ms`,
				);

				resolve(null);
			}, timeoutMs);

			this.waiting.set(key, (msg) => {
				clearTimeout(timer);
				resolve(msg);
			});

			console.log(
				`[gc account ${this.label}] requesting match ${key}`,
			);

			try {
				const body = DetailsRequest.encode({
					match_id: key,
				}).finish();

				this.user.sendToGC(
					DOTA,
					MSG.MatchDetailsRequest,
					{},
					Buffer.from(body),
				);
			} catch (err) {
				clearTimeout(timer);
				this.waiting.delete(key);

				console.error(
					`[gc account ${this.label}] request send failed:`,
					err.message,
				);

				resolve(null);
			}
		});
	}

	close() {
		if (this.closed) return;

		this.closed = true;
		this.ready = false;

		clearInterval(this.helloTimer);
		this.helloTimer = null;

		for (const [key, resolve] of this.waiting) {
			this.waiting.delete(key);
			resolve(null);
		}

		try {
			this.user.logOff();
		} catch (err) {
			console.error(
				`[gc account ${this.label}] logoff error:`,
				err.message,
			);
		}
	}
}

module.exports = { DotaGC };