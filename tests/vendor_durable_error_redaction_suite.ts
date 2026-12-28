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
  const serverSource = await readFile(new URL('../server.ts', import.meta.url), 'utf8');
  const routeStart = serverSource.indexOf("// POST /api/vendor/apply & /api/v1/vendor/apply");
  const routeEnd = serverSource.indexOf("\\napp.get(['/api/admin/vendor-applications'", routeStart);
  assert.ok(routeStart >= 0 && routeEnd > routeStart, 'legacy vendor application route exists');
  const route = serverSource.slice(routeStart, routeEnd);
  assert.match(route, /message: 'Vendor application failed\\. Please try again later\\.'/,
    'legacy route does not return internal exception details');
  assert.doesNotMatch(route, /application:\\s*applicationRecord/,
    'legacy route does not return private KYC document references');
  assert.match(route, /await pstpAuditRepo\\.appendLog/,
    'vendor application audit write is awaited');
  assert.match(route, /allowedSellerCategories/,
    'legacy route filters seller categories through an allowlist');
  console.log('Vendor durable error redaction regression suite passed.');
}

run().catch((error) => {
  console.error('Vendor durable error redaction regression suite failed:', error);
  process.exitCode = 1;
});
