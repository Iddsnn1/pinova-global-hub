import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

async function run() {
  const source = await readFile(new URL('../server.ts', import.meta.url), 'utf8');
  const start = source.indexOf('async function resolveDurableVendorForAuthenticatedUser');
  assert.notEqual(start, -1, 'durable vendor identity resolver exists');
  const end = source.indexOf('\n}', start);
  assert.notEqual(end, -1, 'durable vendor identity resolver is closed');
  const resolver = source.slice(start, end + 2);
  assert.match(resolver, /const uidCandidates = \[user\.piUid\]/, 'durable vendor lookup uses authenticated Pi UID only');
  assert.doesNotMatch(resolver, /user\.(?:id|uid)\b/, 'internal IDs and generic UID aliases cannot be treated as Pi Platform UID');
  console.log('Durable vendor identity namespace regression suite passed.');
}

run().catch((error) => {
  console.error('Durable vendor identity namespace regression suite failed:', error);
  process.exitCode = 1;
});
