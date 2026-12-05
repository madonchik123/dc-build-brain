//   node limits.js <ids.txt> <out.jsonl> <log.jsonl> [--rate 1.5] [--accounts 51]
// Finds the GC's match details limits. Accounts go one at a time: each asks until the GC stops
// answering, so its count is the per-account quota. If later accounts get nothing from the
// start while earlier ones got their full share, the address has a limit of its own.
// Answers are written like salts.js writes them, so the run isn't wasted.
'use strict';

const fs = require('fs');
const path = require('path');
const { DotaGC } = require('./gc');

function arg(name, fallback) {
	const i = process.argv.indexOf(name);
	return i > 0 ? Number(process.argv[i + 1]) : fallback;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function tokens() {
	const all = new Set();
	for (const file of ['.refresh_tokens', '.refresh_token']) {
		const p = path.join(__dirname, file);
		if (fs.existsSync(p)) for (const t of fs.readFileSync(p, 'utf8').split(/\s+/)) if (t) all.add(t);
	}
	return [...all];
}

(async () => {
	const [idsFile, outFile, logFile] = process.argv.slice(2);
	if (!logFile) throw new Error('usage: node limits.js <ids.txt> <out.jsonl> <log.jsonl>');
	const perSecond = arg('--rate', 1.5);
	const limit = arg('--accounts', Infinity);
	const done = new Set();
	if (fs.existsSync(outFile)) {
		for (const line of fs.readFileSync(outFile, 'utf8').split('\n')) if (line) done.add(JSON.parse(line).match_id);
	}
	const queue = fs.readFileSync(idsFile, 'utf8').split(/\s+/).filter((id) => /^\d+$/.test(id) && !done.has(id));
	const out = fs.createWriteStream(outFile, { flags: 'a' });
	const log = (row) => {
		fs.appendFileSync(logFile, JSON.stringify({ at: new Date().toISOString(), ...row }) + '\n');
		console.log(JSON.stringify(row));
	};
	const list = tokens().slice(0, limit);
	log({ event: 'start', accounts: list.length, ids: queue.length });
	let total = 0;
	let empty = 0;
	for (let n = 0; n < list.length && queue.length; n++) {
		const gc = new DotaGC();
		try {
			await gc.connect(list[n]);
		} catch (err) {
			log({ event: 'login failed', account: n + 1, error: err.message });
			continue;
		}
		const started = Date.now();
		let answered = 0;
		let lastAnswer = null;
		let quiet = 0;
		while (queue.length) {
			const id = queue.shift();
			const msg = await gc.matchDetails(id);
			if (!msg) {
				queue.unshift(id);
				quiet++;
				// one slow answer happens; two in a row 20 s apart is the quota
				if (quiet >= 2) break;
				await sleep(20000);
				continue;
			}
			quiet = 0;
			answered++;
			total++;
			lastAnswer = Date.now();
			const m = msg.match || {};
			out.write(JSON.stringify({
				match_id: id, result: msg.result, cluster: m.cluster, salt: m.replay_salt,
				replay_state: m.replay_state || 0, game_mode: m.game_mode, outcome: m.match_outcome, duration: m.duration,
			}) + '\n');
			await sleep(1000 / perSecond);
		}
		gc.close();
		log({
			event: 'account done', account: n + 1, answered, total,
			seconds: Math.round(((lastAnswer || Date.now()) - started) / 1000),
		});
		empty = answered === 0 ? empty + 1 : 0;
		// three fresh accounts in a row with nothing: the address is out, not the accounts
		if (empty >= 3) {
			log({ event: 'address limit', total });
			break;
		}
		await sleep(5000);
	}
	out.end();
	log({ event: 'end', total, left: queue.length });
	setTimeout(() => process.exit(0), 1500);
})().catch((err) => {
	console.error('[limits]', err.message);
	process.exit(1);
});
