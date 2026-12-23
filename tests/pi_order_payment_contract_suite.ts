import assert from 'node:assert/strict';
import { getPiAuthoritativeTransactionId, getPiPaymentCancellationState, isPiPaymentVerifiedAndNotCancelled, matchesPiAmountAt12Decimals } from '../src/server/services/PiOrderPaymentContract';

assert.equal(matchesPiAmountAt12Decimals(2.5, 2.5), true);
assert.equal(matchesPiAmountAt12Decimals(0.000047746523, 0.000047746523), true);

// A mismatch beyond the supported 12-decimal settlement precision must fail.
assert.equal(matchesPiAmountAt12Decimals(2.5000001, 2.5), false);
assert.equal(matchesPiAmountAt12Decimals(0.000047846523, 0.000047746523), false);
assert.equal(matchesPiAmountAt12Decimals(Number.NaN, 2.5), false);
assert.equal(matchesPiAmountAt12Decimals(Infinity, 2.5), false);
assert.equal(matchesPiAmountAt12Decimals(0, 0), false);
assert.equal(matchesPiAmountAt12Decimals(-1, 1), false);

// Settlement transaction IDs must come from Pi's authoritative response only.
assert.equal(getPiAuthoritativeTransactionId({ transaction: { txid: 'pi-tx-123' } }), 'pi-tx-123');
assert.equal(getPiAuthoritativeTransactionId({ transaction: { hash: 'pi-hash-456' } }), 'pi-hash-456');
assert.equal(getPiAuthoritativeTransactionId({ transaction: {} }), '');
assert.equal(getPiAuthoritativeTransactionId({}), '');
assert.equal(getPiAuthoritativeTransactionId(null), '');


console.log('Pi order payment amount contract suite passed.');

assert.equal(getPiPaymentCancellationState({ status: { cancelled: true } }), 'cancelled');
assert.equal(getPiPaymentCancellationState({ status: { user_cancelled: true } }), 'cancelled');
assert.equal(getPiPaymentCancellationState({ status: { developer_completed: true } }), 'completed');
assert.equal(getPiPaymentCancellationState({ status: { developer_completed: true, cancelled: true } }), 'completed');
assert.equal(getPiPaymentCancellationState({ status: { developer_completed: true, user_cancelled: true } }), 'completed');
assert.equal(getPiPaymentCancellationState({ status: { cancelled: false, user_cancelled: false } }), 'not_cancelled');
assert.equal(getPiPaymentCancellationState(null), 'not_cancelled');

assert.equal(isPiPaymentVerifiedAndNotCancelled({ status: { developer_completed: true }, transaction: { verified: true } }), true);
assert.equal(isPiPaymentVerifiedAndNotCancelled({ status: { developer_completed: true, cancelled: true }, transaction: { verified: true } }), false);
assert.equal(isPiPaymentVerifiedAndNotCancelled({ status: { developer_completed: true, user_cancelled: true }, transaction: { verified: true } }), false);
assert.equal(isPiPaymentVerifiedAndNotCancelled({ status: { developer_completed: false }, transaction: { verified: true } }), false);
assert.equal(isPiPaymentVerifiedAndNotCancelled({ status: { developer_completed: true }, transaction: { verified: false } }), false);
assert.equal(isPiPaymentVerifiedAndNotCancelled(null), false);
