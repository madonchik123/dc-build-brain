//   node salts.js <ids.txt> <out.jsonl> [--rate 1] [--per-account 50] [--per-proxy 250] [--minutes 240]
// tokens: STEAM_REFRESH_TOKENS (one per line), else .refresh_token and .refresh_tokens.
// proxies: STEAM_PROXIES, else .proxies; one "host:port:user:pass" per line. Account i always
// goes through proxy i % count, so Steam sees each account on one address. Without proxies
// everything goes out directly.
// Each proxy runs its accounts one after another, at --rate requests a second. An account
// stops at --per-account answers or when the GC goes quiet for it (about 150 in a burst);
// a proxy stops at --per-proxy.
'use strict';

const fs = require('fs');
const path = require('path');
const { DotaGC } = require('./gc');

function arg(name, fallback) {
	const i = process.argv.indexOf(name);
	return i > 0 ? Number(process.argv[i + 1]) : fallback;
}

function lines(envName, files) {
	const env = process.env[envName];
	if (env) return env.split(/\s+/).filter(Boolean);
	const all = new Set();
	for (const file of files) {
		const p = path.join(__dirname, file);
		if (fs.existsSync(p)) for (const t of fs.readFileSync(p, 'utf8').split(/\s+/)) if (t) all.add(t);
	}
	return [...all];
}

// "host:port:user:pass" -> "http://user:pass@host:port"
function proxyUrl(line) {
	if (line.includes('://')) return line;
	const [host, port, user, pass] = line.split(':');
	return user ? `http://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${host}:${port}` : `http://${host}:${port}`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
	const [idsFile, outFile] = process.argv.slice(2);
	if (!idsFile || !outFile) throw new Error('usage: node salts.js <ids.txt> <out.jsonl>');
	const perSecond = arg('--rate', 1);
	const perAccount = arg('--per-account', 50);
	const perProxy = arg('--per-proxy', 250);
	const deadline = Date.now() + arg('--minutes', 240) * 60000;

	const tokens = lines('STEAM_REFRESH_TOKENS', ['.refresh_tokens', '.refresh_token']);
	if (tokens.length === 0) throw new Error('no refresh token; run login.js or login_many.js first');
	const proxies = lines('STEAM_PROXIES', ['.proxies']).map(proxyUrl);

	const done = new Set();
	if (fs.existsSync(outFile)) {
		for (const line of fs.readFileSync(outFile, 'utf8').split('\n')) {
			if (line) done.add(JSON.parse(line).match_id);
		}
	}
	const queue = fs
		.readFileSync(idsFile, 'utf8')
		.split(/\s+/)
		.filter((id) => /^\d+$/.test(id) && !done.has(id));
	const total = queue.length;
	console.log(`[salts] ${total} to ask, ${done.size} already done, ${tokens.length} accounts, ${proxies.length} proxies`);

	const out = fs.createWriteStream(outFile, { flags: 'a' });
	let answered = 0;

	// one account until its share is used or the GC stops answering it
	async function account(token, n, proxy, budget) {
		const gc = new DotaGC(proxy);
		try {
			await gc.connect(token);
		} catch (err) {
			console.log(`[salts] account ${n}: ${err.message}`);
			return 0;
		}
		let got = 0;
		let quiet = 0;
		while (queue.length && got < budget && Date.now() < deadline) {
			const id = queue.shift();
			const msg = await gc.matchDetails(id);
			if (!msg) {
				queue.push(id);
				// one slow answer happens; a second in a row is the quota
				if (++quiet >= 2) {
					console.log(`[salts] account ${n} out of quota after ${got}`);
					break;
				}
				await sleep(20000);
				continue;
			}
			quiet = 0;
			got++;
			answered++;
			const m = msg.match || {};
			out.write(
				JSON.stringify({
					match_id: id,
					result: msg.result,
					cluster: m.cluster,
					salt: m.replay_salt,
					replay_state: m.replay_state || 0,
					game_mode: m.game_mode,
					outcome: m.match_outcome,
					duration: m.duration,
				}) + '\n',
			);
			if (answered % 100 === 0) console.log(`[salts] ${answered}/${total}`);
			await sleep(1000 / perSecond);
		}
		gc.close();
		return got;
	}

	// each lane is one address: its accounts in turn, never more than perProxy answers
	const lanes = Math.max(proxies.length, 1);
	async function lane(k) {
		let used = 0;
		for (let i = k; i < tokens.length; i += lanes) {
			if (!queue.length || used >= perProxy || Date.now() >= deadline) break;
			used += await account(tokens[i], i + 1, proxies[k], Math.min(perAccount, perProxy - used));
		}
		console.log(`[salts] lane ${k + 1}: ${used} answers`);
	}

	await Promise.all(Array.from({ length: lanes }, (_, k) => lane(k)));
	out.end();
	console.log(`[salts] done: ${answered} answered, ${queue.length} left`);
	setTimeout(() => process.exit(0), 1500);
})().catch((err) => {
	console.error('[salts]', err.message);
	process.exit(1);
});
