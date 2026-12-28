import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

async function run() {
  const source = await readFile(new URL('../src/server/routes/vendorSellerRoutes.ts', import.meta.url), 'utf8');
  assert.match(source, /const uidCandidates = \[req\.user\?\.piUid\]/, 'seller ownership fallback uses verified Pi UID only');
  assert.doesNotMatch(source, /const uidCandidates = \[req\.user\?\.piUid,\s*req\.user\?\.id\]/, 'internal PiNova identity ID cannot be treated as a Pi UID');
  console.log('Vendor seller identity namespace regression suite passed.');
}

run().catch((error) => {
  console.error('Vendor seller identity namespace regression suite failed:', error);
  process.exitCode = 1;
});
