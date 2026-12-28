import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

async function run() {
  const source = await readFile(new URL('../api/vendor/apply-durable.ts', import.meta.url), 'utf8');
  assert.ok(source.includes("message: 'Vendor application failed. Please try again later.'"),
    'durable route returns a safe generic failure message');
  assert.ok(!source.includes("message: error?.message || 'Vendor application failed.'"),
    'durable route does not return internal exception details');

  const durableSource = await readFile(new URL('../api/vendor/apply-durable.ts', import.meta.url), 'utf8');
  assert.ok(durableSource.includes('user.isMachineKey || !user.piUid'),
    'durable route requires a verified Pi UID and rejects machine credentials');

  const serverSource = await readFile(new URL('../server.ts', import.meta.url), 'utf8');
  const routeStart = serverSource.indexOf("// POST /api/vendor/apply & /api/v1/vendor/apply");
  const routeEnd = serverSource.indexOf("\napp.get(['/api/admin/vendor-applications'", routeStart);
  assert.ok(routeStart >= 0 && routeEnd > routeStart, 'legacy vendor application route exists');
  const route = serverSource.slice(routeStart, routeEnd);
  assert.ok(route.includes("message: 'Vendor application failed. Please try again later.'"),
    'legacy route does not return internal exception details');
  assert.ok(!route.includes('application: applicationRecord'),
    'legacy route does not return private KYC document references');
  assert.ok(route.includes('await pstpAuditRepo.appendLog'),
    'vendor application audit write is awaited');
  assert.ok(route.includes('allowedSellerCategories'),
    'legacy route filters seller categories through an allowlist');
  assert.ok(route.includes("typeof rawReference !== 'string'"),
    'legacy route rejects non-string KYC references without throwing');
  assert.ok(route.includes('id: `doc_${Date.now()}_${idx}`'),
    'legacy route assigns server-generated KYC document IDs');
  assert.ok(route.includes('uploadedAt: new Date().toISOString()'),
    'legacy route assigns server-generated KYC upload timestamps');
  assert.ok(route.includes('req.user?.isMachineKey || !req.user?.piUid'),
    'legacy route rejects machine credentials and sessions without a verified Pi UID');

  const ordersSource = await readFile(new URL('../api/orders.ts', import.meta.url), 'utf8');
  const fulfillmentStart = ordersSource.indexOf("if (req.method === 'PATCH' && path.endsWith('/fulfillment'))");
  const fulfillmentEnd = ordersSource.indexOf("if (req.method === 'POST' && path.endsWith('/confirm-receipt'))", fulfillmentStart);
  assert.ok(fulfillmentStart >= 0 && fulfillmentEnd > fulfillmentStart, 'seller fulfillment route exists');
  const fulfillmentRoute = ordersSource.slice(fulfillmentStart, fulfillmentEnd);
  assert.ok(fulfillmentRoute.includes('MIXED_SELLER_FULFILLMENT_REQUIRES_SPLIT'),
    'seller cannot advance a mixed-seller checkout as a whole');
  assert.ok(fulfillmentRoute.includes('normalizeUsername(item.product?.sellerId) !== merchantUsername'),
    'fulfillment verifies every order item belongs to the acting seller');

  const sessionStart = serverSource.indexOf("error: 'SESSION_CREATION_FAILED'");
  assert.ok(sessionStart >= 0, 'session creation failure handler exists');
  const sessionContext = serverSource.slice(sessionStart - 180, sessionStart + 180);
  assert.ok(sessionContext.includes('Unable to establish a session. Please try again later.'),
    'session creation errors are redacted from client responses');
  assert.ok(sessionContext.includes("console.error('[auth-session]'"),
    'session creation errors remain available in server logs');
  console.log('Vendor durable error redaction regression suite passed.');
}

run().catch((error) => {
  console.error('Vendor durable error redaction regression suite failed:', error);
  process.exitCode = 1;
});
