//   node login_many.js <accounts.txt> [--delay 15]
// accounts.txt: one "login:password" or "login----password----mail----mail password" per line;
// lines of dashes are skipped. Each account is logged in, given Dota 2 (free
// license, app 570) if it doesn't have it, and its refresh token is kept in .tokens.json.
// .refresh_tokens is rewritten from it, one token per line, for salts.js and the CI secret.
// Accounts already in .tokens.json are skipped, so a run can be stopped and started again.
// Steam Guard codes, if an account has it on, are asked for on stdin.
'use strict';

const fs = require('fs');
const path = require('path');
const SteamUser = require('steam-user');

const DOTA = 570;
const STORE = path.join(__dirname, '.tokens.json');
const TOKENS = path.join(__dirname, '.refresh_tokens');

function arg(name, fallback) {
	const i = process.argv.indexOf(name);
	return i > 0 ? Number(process.argv[i + 1]) : fallback;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function load() {
	return fs.existsSync(STORE) ? JSON.parse(fs.readFileSync(STORE, 'utf8')) : {};
}

function save(store) {
	fs.writeFileSync(STORE, JSON.stringify(store, null, 1), { mode: 0o600 });
	const lines = Object.values(store).map((row) => row.token);
	fs.writeFileSync(TOKENS, lines.join('\n') + '\n', { mode: 0o600 });
}

// resolves with the refresh token, or rejects with the Steam error
function login(accountName, password) {
	return new Promise((resolve, reject) => {
		const user = new SteamUser();
		let token = null;
		let licensed = false;
		const done = (err) => {
			clearTimeout(timer);
			user.removeAllListeners();
			user.on('error', () => {});
			user.logOff();
			if (err) reject(err);
			else resolve({ token, licensed });
		};
		const timer = setTimeout(() => done(new Error('timed out')), 120000);
		const finish = () => {
			if (token && licensed) done();
		};
		user.on('refreshToken', (t) => {
			token = t;
			finish();
		});
		user.on('error', (err) => done(err));
		// an account that already has Dota 2 just gets nothing granted
		user.on('loggedOn', () => {
			user.requestFreeLicense([DOTA], (err, grantedPackages, grantedApps) => {
				if (err) return done(err);
				licensed = (grantedApps || []).includes(DOTA) ? 'added' : 'already owned';
				finish();
			});
		});
		user.logOn({ accountName, password });
	});
}

(async () => {
	const file = process.argv[2];
	if (!file) throw new Error('usage: node login_many.js <accounts.txt> [--delay 15]');
	const delay = arg('--delay', 15) * 1000;
	const accounts = fs
		.readFileSync(file, 'utf8')
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line && !line.startsWith('#'))
		.map((line) => {
			// seller lists: login----password----mail----mail password, with dashed lines between
			if (line.includes('----')) {
				const [name, password] = line.split('----');
				return name && password ? { name, password } : null;
			}
			const at = line.indexOf(':');
			return at > 0 ? { name: line.slice(0, at), password: line.slice(at + 1) } : null;
		})
		.filter(Boolean);
	const store = load();
	let ok = 0;
	let failed = 0;
	for (let i = 0; i < accounts.length; i++) {
		const { name, password } = accounts[i];
		if (store[name]) {
			console.log(`${name}: already done`);
			continue;
		}
		try {
			const { token, licensed } = await login(name, password);
			store[name] = { token, at: new Date().toISOString() };
			save(store);
			ok++;
			console.log(`${name}: token saved, Dota 2 ${licensed}`);
		} catch (err) {
			failed++;
			console.log(`${name}: ${err.message}`);
			// Steam throttles logins from one address; back off hard before the next one
			if (/RateLimit/i.test(err.message)) {
				console.log('rate limited, waiting 30 minutes');
				await sleep(30 * 60 * 1000);
				i--;
				failed--;
				continue;
			}
		}
		if (i < accounts.length - 1) await sleep(delay);
	}
	console.log(`done: ${ok} new, ${failed} failed, ${Object.keys(store).length} tokens in ${path.basename(TOKENS)}`);
	process.exit(0);
})();
