import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

async function run() {
  const source = await readFile(new URL('../server.ts', import.meta.url), 'utf8');
  const start = source.indexOf('const configuredCorsOrigins');
  const end = source.indexOf('// Logging Middleware', start);
  assert.ok(start >= 0 && end > start, 'CORS origin policy exists');
  const cors = source.slice(start, end);
  assert.ok(cors.includes("parsed.protocol !== 'https:'"), 'production CORS requires HTTPS');
  assert.ok(cors.includes("parsed.hostname.endsWith('.minepi.com')"), 'Pi Browser subdomains remain supported');
  assert.ok(cors.includes("'https://preview.iddsnn.com'"), 'Preview origin is allowlisted');
  assert.ok(cors.includes('PINOVA_ALLOWED_ORIGINS'), 'additional origins require explicit configuration');
  assert.ok(!cors.includes("endsWith('.vercel.app')"), 'arbitrary Vercel preview origins are not trusted');
  console.log('PiNova CORS allowlist regression suite passed.');
}

run().catch((error) => {
  console.error('PiNova CORS allowlist regression suite failed:', error);
  process.exitCode = 1;
});
