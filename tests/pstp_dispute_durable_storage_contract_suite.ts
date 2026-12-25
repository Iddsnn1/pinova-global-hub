import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.join(here, '..', 'server.ts'), 'utf8');
const routeStart = source.indexOf("app.post(['/api/pstp/disputes'");
assert.notEqual(routeStart, -1, 'PSTP dispute creation route exists');

const nextRoute = source.indexOf('\napp.', routeStart + 1);
const routeSource = source.slice(routeStart, nextRoute === -1 ? undefined : nextRoute);

assert.match(
  routeSource,
  /if\s*\(!durableOrderStorageEnabled\(\)\)\s*\{[\s\S]*?DURABLE_ORDER_STORAGE_UNAVAILABLE[\s\S]*?return;/,
  'dispute creation fails closed when durable Neon order storage is unavailable'
);
assert.match(
  routeSource,
  /const order = await getDurableOrder\(cleanOrderId\);/,
  'dispute creation reads the order from the canonical durable store'
);
assert.doesNotMatch(
  routeSource,
  /orderRepo\.findById\(cleanOrderId\)/,
  'dispute creation never falls back to process-local JSON order storage'
);

console.log('PSTP dispute durable-order storage contract: GREEN');
