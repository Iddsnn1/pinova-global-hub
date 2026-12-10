import assert from 'node:assert/strict';
import { matchesPiPaymentNetwork, resolvePiServerNetworkConfig } from '../src/server/services/PiServerNetworkPolicy';

assert.equal(resolvePiServerNetworkConfig({}), null, 'missing config must fail closed');
assert.equal(resolvePiServerNetworkConfig({ PI_NETWORK: 'unknown' }), null, 'unknown network must fail closed');
assert.equal(resolvePiServerNetworkConfig({ PI_SANDBOX_MODE: 'sometimes' }), null, 'invalid sandbox flag must fail closed');

assert.deepEqual(
  resolvePiServerNetworkConfig({ PI_NETWORK: 'mainnet' }),
  { network: 'MAINNET', sandbox: false }
);
assert.deepEqual(
  resolvePiServerNetworkConfig({ PI_NETWORK: 'production', PI_SANDBOX_MODE: 'false' }),
  { network: 'MAINNET', sandbox: false }
);
assert.deepEqual(
  resolvePiServerNetworkConfig({ PI_NETWORK: 'testnet', PI_SANDBOX_MODE: 'true' }),
  { network: 'SANDBOX', sandbox: true }
);
assert.deepEqual(
  resolvePiServerNetworkConfig({ VITE_PI_ENV: 'sandbox', VITE_PI_SANDBOX: '1' }),
  { network: 'SANDBOX', sandbox: true }
);

assert.equal(
  resolvePiServerNetworkConfig({ PI_NETWORK: 'mainnet', PI_SANDBOX_MODE: 'true' }),
  null,
  'conflicting primary settings must fail closed'
);
assert.equal(
  resolvePiServerNetworkConfig({ PI_NETWORK: 'testnet', VITE_PI_ENV: 'mainnet' }),
  null,
  'legacy and primary settings must agree'
);
assert.equal(
  resolvePiServerNetworkConfig({ PI_NETWORK: 'mainnet', VITE_PI_SANDBOX: 'true' }),
  null,
  'legacy sandbox flag must agree with primary settings'
);


const mainnet = resolvePiServerNetworkConfig({ PI_NETWORK: 'mainnet' })!;
const testnet = resolvePiServerNetworkConfig({ PI_NETWORK: 'testnet' })!;
assert.equal(matchesPiPaymentNetwork({ network: 'Pi Network' }, mainnet), true);
assert.equal(matchesPiPaymentNetwork({ network: 'Pi Testnet' }, testnet), true);
assert.equal(matchesPiPaymentNetwork({ network: 'Pi Testnet' }, mainnet), false);
assert.equal(matchesPiPaymentNetwork({ network: 'Pi Network' }, testnet), false);
assert.equal(matchesPiPaymentNetwork({ amount: 1 }, testnet), false, 'missing payment network must fail closed');
assert.equal(matchesPiPaymentNetwork(null, testnet), false, 'missing payment data must fail closed');

console.log('Pi server network policy suite passed.');
