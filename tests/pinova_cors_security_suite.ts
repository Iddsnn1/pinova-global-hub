import assert from 'node:assert/strict';
import { applyPiNovaCors } from '../src/server/security/cors';

function check(origin: string | undefined, production: boolean, configured = '') {
  const previousMode = process.env.NODE_ENV;
  const previousOrigins = process.env.PINOVA_ALLOWED_ORIGINS;
  process.env.NODE_ENV = production ? 'production' : 'test';
  process.env.PINOVA_ALLOWED_ORIGINS = configured;

  const headers: Record<string, string> = {};
  const req = { headers: { origin } } as any;
  const res = { setHeader(name: string, value: string) { headers[name] = value; } } as any;
  const allowed = applyPiNovaCors(req, res);

  if (previousMode === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = previousMode;
  if (previousOrigins === undefined) delete process.env.PINOVA_ALLOWED_ORIGINS;
  else process.env.PINOVA_ALLOWED_ORIGINS = previousOrigins;

  return { allowed, headers };
}

assert.equal(check('https://iddsnn.com', true).allowed, true);
assert.equal(check('https://preview.iddsnn.com', true).headers['Access-Control-Allow-Origin'], 'https://preview.iddsnn.com');
assert.equal(check('https://app-cdn.minepi.com', true).allowed, true);
assert.equal(check('https://subdomain.minepi.com', true).allowed, true);
assert.equal(check('http://subdomain.minepi.com', true).allowed, false);
assert.equal(check('http://iddsnn.com', true).allowed, false);
assert.equal(check('https://attacker.example', true).allowed, false);
assert.equal(check('https://anything.vercel.app', true).allowed, false);
assert.equal(check('http://localhost:5173', false).allowed, true);
assert.equal(check('http://localhost:5173', true).allowed, false);
assert.equal(check('https://staging.iddsnn.com', true, 'https://staging.iddsnn.com').allowed, true);
assert.equal(check(undefined, true).allowed, true, 'server-to-server requests without Origin remain supported');

console.log('PiNova CORS security suite passed.');
