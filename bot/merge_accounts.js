// node merge_accounts.js <list.txt> [more.txt ...]
//   [--out accounts.txt] [--reset] [--dry-run]
//
// Merges seller account lists into bot/accounts.txt without duplicates.
// Accepts the formats login_many.js accepts:
//   login:password
//   login----password----mail----mail password
// Header lines, blank lines and rows of dashes are ignored, so a raw seller export
// can be dropped in as-is. Existing entries keep their position; new ones are
// appended with the separators the file already uses.
//
// --reset throws the current accounts.txt away and rebuilds it from the given lists.
// Use it when the lists you have are the complete set of what you own; it cannot lose
// anything that is also in those files, and .tokens.json is left untouched.
'use strict';

const fs = require('fs');
const path = require('path');

function stringArg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i > 0 && process.argv[i + 1] != null ? process.argv[i + 1] : fallback;
}

const DRY = process.argv.includes('--dry-run');
const RESET = process.argv.includes('--reset');
const OUT = path.isAbsolute(stringArg('--out', 'accounts.txt'))
  ? stringArg('--out', 'accounts.txt')
  : path.join(__dirname, stringArg('--out', 'accounts.txt'));

const DASHES = /^-+$/;

function parseName(line) {
  const trimmed = line.trim();
  if (!trimmed || DASHES.test(trimmed)) return null;
  if (trimmed.startsWith('#')) return null;
  if (trimmed.includes('----')) {
    const parts = trimmed.split('----');
    if (parts.length < 2) return null;
    const name = parts[0].trim();
    const password = parts[1].trim();
    if (!name || !password) return null;
    // A seller header ("Aвтoрег | Россия") has no password and no dashes-4.
    return { name, password, line: trimmed };
  }
  const at = trimmed.indexOf(':');
  if (at <= 0) return null;
  return { name: trimmed.slice(0, at).trim(), password: trimmed.slice(at + 1).trim(), line: trimmed };
}

function readAccounts(file) {
  if (!fs.existsSync(file)) throw new Error(`missing ${file}`);
  const out = [];
  const seen = new Set();
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const acc = parseName(line);
    if (!acc) continue;
    const key = acc.name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(acc);
  }
  return out;
}

const files = process.argv.slice(2).filter((a) => !a.startsWith('--') && a !== OUT);
if (!files.length) throw new Error('usage: node merge_accounts.js <list.txt> [more.txt ...] [--out accounts.txt]');

const existing = RESET ? [] : readAccounts(OUT);
const have = new Set(existing.map((a) => a.name.toLowerCase()));

if (RESET) console.log(`--reset: rebuilding ${path.basename(OUT)} from the given lists`);

const added = [];
const dupes = [];
const perFile = [];

for (const file of files) {
  const list = readAccounts(file);
  let fresh = 0;
  for (const acc of list) {
    const key = acc.name.toLowerCase();
    if (have.has(key)) {
      dupes.push(acc.name);
      continue;
    }
    have.add(key);
    added.push(acc);
    fresh++;
  }
  perFile.push(`${path.basename(file)}: ${list.length} accounts, ${fresh} new`);
}

console.log(`existing: ${existing.length} in ${path.basename(OUT)}`);
for (const line of perFile) console.log(`  ${line}`);
console.log(`duplicates skipped: ${dupes.length}`);
console.log(`to add: ${added.length}`);

if (!added.length) {
  console.log('nothing to do');
  process.exit(0);
}
console.log('first 3 new:');
for (const acc of added.slice(0, 3)) console.log(`  ${acc.name}`);

if (DRY) {
  console.log('dry run: accounts.txt not touched');
  process.exit(0);
}

// Keep the file's own shape: if it uses dashed separators, use them for the new rows.
const original = fs.readFileSync(OUT, 'utf8');
const usesDashes = /^-{20,}$/m.test(original);
const separator = '-'.repeat(61);

let body = RESET ? '' : original;
if (body.length && !body.endsWith('\n')) body += '\n';
for (const acc of added) {
  if (usesDashes && body.trim().length) body += separator + '\n';
  body += acc.line + '\n';
}

fs.writeFileSync(OUT, body, 'utf8');
console.log(`wrote ${existing.length + added.length} accounts to ${OUT}`);
