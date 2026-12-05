// Ask the GC for replay salts, with one or more bot accounts working through the list together.
//   node salts.js <ids.txt> <out.jsonl> [--rate 1.5] [--max 3000] [--rest 1800]
// ids.txt holds one match id per line. Each answer is appended to out.jsonl as
// {match_id, cluster, salt, replay_state, game_mode, outcome, duration, result}, so an interrupted
// run picks up where it stopped.
//
// Tokens: STEAM_REFRESH_TOKENS (one per line), else STEAM_REFRESH_TOKEN, else .refresh_token,
// else .refresh_tokens (one per line). Each account answers about 150 requests in a burst before
// the GC goes quiet for it; a quiet account rests for --rest seconds while the others carry on.
'use strict';

const fs = require('fs');
const path = require('path');
const { DotaGC } = require('./gc');

function arg(name, fallback) {
	const i = process.argv.indexOf(name);
	return i > 0 ? Number(process.argv[i + 1]) : fallback;
}

function tokens() {
	const env = process.env.STEAM_REFRESH_TOKENS || process.env.STEAM_REFRESH_TOKEN;
	if (env) return env.split(/\s+/).filter(Boolean);
	for (const file of ['.refresh_token', '.refresh_tokens']) {
		const p = path.join(__dirname, file);
		if (fs.existsSync(p)) return fs.readFileSync(p, 'utf8').split(/\s+/).filter(Boolean);
	}
	throw new Error('no refresh token; run login.js first');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
	const [idsFile, outFile] = process.argv.slice(2);
	if (!idsFile || !outFile) throw new Error('usage: node salts.js <ids.txt> <out.jsonl>');
	const perSecond = arg('--rate', 1.5);
	const max = arg('--max', Infinity);
	const restMs = arg('--rest', 1800) * 1000;
	const deadline = Date.now() + arg('--minutes', 300) * 60000;

	const done = new Set();
	if (fs.existsSync(outFile)) {
		for (const line of fs.readFileSync(outFile, 'utf8').split('\n')) {
			if (line) done.add(JSON.parse(line).match_id);
		}
	}
	const queue = fs
		.readFileSync(idsFile, 'utf8')
		.split(/\s+/)
		.filter((id) => /^\d+$/.test(id) && !done.has(id))
		.slice(0, max);
	const total = queue.length;
	console.log(`[salts] ${total} to ask, ${done.size} already done`);

	const out = fs.createWriteStream(outFile, { flags: 'a' });
	let answered = 0;

	async function worker(token, n) {
		const gc = new DotaGC();
		try {
			await gc.connect(token);
		} catch (err) {
			console.log(`[salts] account ${n}: ${err.message}`);
			return;
		}
		console.log(`[salts] account ${n} ready`);
		let misses = 0;
		while (queue.length && Date.now() < deadline) {
			const id = queue.shift();
			const msg = await gc.matchDetails(id);
			if (!msg) {
				// Quiet means this account hit its quota. Put the id back and rest.
				queue.unshift(id);
				misses++;
				const wait = misses === 1 ? 20000 : restMs;
				console.log(`[salts] account ${n} throttled, resting ${Math.round(wait / 1000)} s`);
				await sleep(wait);
				continue;
			}
			misses = 0;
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
			answered++;
			if (answered % 100 === 0) console.log(`[salts] ${answered}/${total}`);
			await sleep(1000 / perSecond);
		}
		gc.close();
	}

	const list = tokens();
	console.log(`[salts] ${list.length} account(s)`);
	await Promise.all(list.map((t, i) => worker(t, i + 1)));
	out.end();
	console.log(`[salts] done: ${answered} answered, ${queue.length} left`);
	setTimeout(() => process.exit(0), 1500);
})().catch((err) => {
	console.error('[salts]', err.message);
	process.exit(1);
});
