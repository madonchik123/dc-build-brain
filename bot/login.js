// One-time login for the bot account. Run it yourself in a terminal: it asks for the account
// name, password and Steam Guard code, then saves a refresh token (valid ~200 days) to
// .refresh_token next to this file. Nothing else is stored. Put the token in the repo secret
// STEAM_REFRESH_TOKEN for CI:  gh secret set STEAM_REFRESH_TOKEN < .refresh_token
'use strict';

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const SteamUser = require('steam-user');

function ask(question, hidden) {
	const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
	if (hidden) {
		rl._writeToOutput = (s) => {
			if (s.includes(question)) rl.output.write(s);
		};
	}
	return new Promise((resolve) =>
		rl.question(question, (answer) => {
			rl.close();
			if (hidden) process.stdout.write('\n');
			resolve(answer.trim());
		}),
	);
}

(async () => {
	const accountName = await ask('Steam account name: ');
	const password = await ask('Password (hidden): ', true);
	const user = new SteamUser();

	// steam-user prompts for the Steam Guard code on stdin by itself
	user.on('refreshToken', (token) => {
		const file = path.join(__dirname, '.refresh_token');
		fs.writeFileSync(file, token, { mode: 0o600 });
		console.log(`Saved the refresh token to ${file}`);
		user.logOff();
		setTimeout(() => process.exit(0), 1000);
	});
	user.on('error', (err) => {
		console.error('Login failed:', err.message);
		process.exit(1);
	});
	user.logOn({ accountName, password });
})();
