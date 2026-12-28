import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

async function run() {
  const source = await readFile(new URL('../api/vendor/apply-durable.ts', import.meta.url), 'utf8');
  assert.match(
    source,
    /message: 'Vendor application failed\. Please try again later\.'/,
    'vendor application failures return a safe generic message'
  );
  assert.doesNotMatch(
    source,
    /message: error\?\.message \|\| 'Vendor application failed\.'/,
    'internal exception messages are not returned to API clients'
  );
  console.log('Vendor durable error redaction regression suite passed.');
}

run().catch((error) => {
  console.error('Vendor durable error redaction regression suite failed:', error);
  process.exitCode = 1;
});
