import assert from 'node:assert/strict';
import { validateCompletedPaymentReplay } from '../src/server/services/PiPaymentReplayGuard';

const matching = validateCompletedPaymentReplay('tx-original-123', 'tx-original-123');
assert.deepEqual(matching, { ok: true, txid: 'tx-original-123' });

const matchingTrimmed = validateCompletedPaymentReplay('  tx-original-123  ', 'tx-original-123');
assert.deepEqual(matchingTrimmed, { ok: true, txid: 'tx-original-123' });

const mismatched = validateCompletedPaymentReplay('tx-original-123', 'tx-attacker-456');
assert.deepEqual(mismatched, { ok: false, error: 'PI_TRANSACTION_ID_MISMATCH' });

const missingPersisted = validateCompletedPaymentReplay(undefined, 'tx-client-456');
assert.deepEqual(missingPersisted, { ok: false, error: 'PI_COMPLETION_TXID_UNAVAILABLE' });

const emptyRequested = validateCompletedPaymentReplay('tx-original-123', '   ');
assert.deepEqual(emptyRequested, { ok: false, error: 'PI_TRANSACTION_ID_MISMATCH' });

console.log('Pi payment completion replay guard: 5 assertions passed');
