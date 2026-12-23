import assert from 'node:assert/strict';
import { PaymentLedgerRepository } from '../src/server/db/repositories/PaymentLedgerRepository';

const failingSql = () => {
  const query = async () => { throw new Error('SIMULATED_NEON_WRITE_FAILURE'); };
  return query;
};
const repository = new PaymentLedgerRepository(failingSql, () => true);

await assert.rejects(
  repository.recordApproval('pay-approval-fail'),
  /SIMULATED_NEON_WRITE_FAILURE/
);
await assert.rejects(
  repository.recordCompletion('pay-completion-fail', 'tx-completion-fail'),
  /SIMULATED_NEON_WRITE_FAILURE/
);
await assert.rejects(
  repository.recordCancellation('pay-cancel-fail'),
  /SIMULATED_NEON_WRITE_FAILURE/
);

const unavailable = new PaymentLedgerRepository(failingSql, () => false);
await assert.rejects(unavailable.findByPaymentId('pay-1'), /PAYMENT_LEDGER_STORAGE_UNAVAILABLE/);
console.log('Payment ledger Neon persistence failure suite passed.');
