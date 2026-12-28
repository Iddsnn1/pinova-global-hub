import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

async function run() {
  const source = await readFile(new URL('../server.ts', import.meta.url), 'utf8');
  const start = source.indexOf('function isAllowedCorsOrigin');
  const end = source.indexOf('\napp.use((req, res, next) => {', start);
  assert.ok(start >= 0 && end > start, 'CORS origin validator exists');
  const validator = source.slice(start, end);
  assert.ok(validator.includes("parsed.protocol !== 'https:'"), 'production CORS requires HTTPS');
  assert.ok(validator.includes("parsed.hostname.endsWith('.minepi.com')"), 'Pi Browser subdomains remain supported');
  assert.ok(validator.includes("'https://preview.iddsnn.com'"), 'verified Preview origin is allowlisted');
  assert.ok(validator.includes('PINOVA_ALLOWED_ORIGINS'), 'additional origins require explicit configuration');
  assert.ok(!validator.includes("endsWith('.vercel.app')"), 'arbitrary Vercel preview origins are not trusted');
  console.log('PiNova CORS allowlist regression suite passed.');
}

run().catch((error) => {
  console.error('PiNova CORS allowlist regression suite failed:', error);
  process.exitCode = 1;
});
