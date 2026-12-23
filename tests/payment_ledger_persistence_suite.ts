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


const cancellationSqlCalls: string[] = [];
const now = new Date().toISOString();
const cancelledRow = {
  payment_id: 'pay-cancelled',
  status: 'CANCELLED',
  approval_status: 'PENDING',
  completion_status: 'PENDING',
  timestamp_ms: Date.now(),
  metadata: { cancelReason: 'Confirmed by Pi Platform' },
  created_at: now,
  updated_at: now
};
const cancellationRepo = new PaymentLedgerRepository(
  () => async (strings: TemplateStringsArray) => {
    const statement = strings.join('?');
    cancellationSqlCalls.push(statement);
    return [cancelledRow];
  },
  () => true
);
const cancellation = await cancellationRepo.recordCancellation('pay-cancelled', 'Confirmed by Pi Platform');
assert.equal(cancellation?.status, 'CANCELLED', 'A verified cancellation arriving before approval must be persisted');
assert.equal(cancellation?.paymentId, 'pay-cancelled');
assert.match(cancellationSqlCalls[0], /INSERT INTO public\\.payment_ledger/);
assert.match(cancellationSqlCalls[0], /WHERE payment_ledger\\.status <> 'COMPLETED'/);
assert.doesNotMatch(cancellationSqlCalls[0], /UPDATE public\\.payment_ledger/);

const completedPaymentRepo = new PaymentLedgerRepository(
  () => async () => [],
  () => true
);
assert.equal(
  await completedPaymentRepo.recordCancellation('pay-already-completed', 'Confirmed by Pi Platform'),
  null,
  'A completed payment must not be downgraded to cancelled'
);

const unavailable = new PaymentLedgerRepository(failingSql, () => false);
await assert.rejects(unavailable.findByPaymentId('pay-1'), /PAYMENT_LEDGER_STORAGE_UNAVAILABLE/);
console.log('Payment ledger Neon persistence failure suite passed.');
