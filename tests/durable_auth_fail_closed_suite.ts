import assert from 'node:assert/strict';
import crypto from 'node:crypto';

process.env.NODE_ENV = 'production';
process.env.DATABASE_URL = '';
process.env.JWT_SECRET = 'pinova-durable-auth-test-secret';
process.env.ADMIN_API_KEY = 'pinova-test-machine-admin-key';

const { AuthorizationService } = await import('../src/server/auth/AuthorizationService');
const productionAuth = new AuthorizationService();

const payload = Buffer.from(JSON.stringify({
  v: 1,
  username: 'attacker',
  roles: ['PLATFORM_ADMIN', 'COMPLIANCE_ADMIN'],
  exp: Date.now() + 60_000,
  nonce: 'forged-v1'
})).toString('base64url');
const signature = crypto.createHmac('sha256', process.env.JWT_SECRET!)
  .update(payload).digest('base64url');

assert.equal(
  await productionAuth.verifyToken(`pinova_sess_v1_${payload}.${signature}`),
  null,
  'Legacy stateless v1 sessions are rejected in production'
);
assert.equal(
  await productionAuth.verifyToken('pinova_test_token_attacker'),
  null,
  'Development test tokens are rejected in production'
);
assert.deepEqual(
  (await productionAuth.verifyToken(process.env.ADMIN_API_KEY!))?.roles,
  ['PLATFORM_ADMIN'],
  'Machine key is limited to the platform-admin role'
);
await assert.rejects(
  productionAuth.createSession({ username: 'unverified-user', uid: 'uid-test' }),
  /DURABLE_AUTH_DATABASE_REQUIRED/,
  'Production cannot issue a session using instance-local storage'
);

process.env.NODE_ENV = 'development';
process.env.ADMIN_API_KEY = '';
const localAuth = new AuthorizationService();
await assert.rejects(
  localAuth.createSession({ username: 'username-only-session' }),
  /AUTH_VERIFIED_IDENTITY_REQUIRED/,
  'A username without a verified Pi UID cannot establish a user session'
);
const session = await localAuth.createSession({
  username: 'durable_logout_test',
  uid: 'pi-test-uid',
  roles: ['PIONEER']
});
assert.ok(await localAuth.verifyToken(session.token), 'Development session is initially valid');
assert.equal(await localAuth.invalidateSession(session.token), true, 'Logout persists local test revocation');
assert.equal(await localAuth.verifyToken(session.token), null, 'Revoked session cannot be replayed');

console.log('PASS: durable auth fail-closed and logout regression checks.');
