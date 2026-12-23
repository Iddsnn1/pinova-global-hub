import assert from 'node:assert/strict';
import { PaymentLedgerRepository } from '../src/server/db/repositories/PaymentLedgerRepository';
import { StorageEngine } from '../src/server/db/StorageEngine';

// A failed disk write must never be reported as a successful ledger mutation.
const originalSet = StorageEngine.prototype.set;
try {
  StorageEngine.prototype.set = function <T extends { id?: string; [key: string]: any }>(
    _key: string,
    _value: T
  ): boolean {
    return false;
  };

  const repository = new PaymentLedgerRepository();
  assert.throws(
    () => repository.recordApproval('pay-approval-fail'),
    /PAYMENT_LEDGER_PERSISTENCE_FAILED/
  );
  assert.throws(
    () => repository.recordCompletion('pay-completion-fail', 'tx-completion-fail'),
    /PAYMENT_LEDGER_PERSISTENCE_FAILED/
  );

  // Cancellation must also fail closed rather than returning an updated record.
  const cancellationRepository = new PaymentLedgerRepository();
  // Seed through the normal method before simulating a failed update.
  StorageEngine.prototype.set = originalSet;
  cancellationRepository.recordApproval('pay-cancel-fail');
  StorageEngine.prototype.set = function <T extends { id?: string; [key: string]: any }>(
    _key: string,
    _value: T
  ): boolean {
    return false;
  };
  assert.throws(
    () => cancellationRepository.recordCancellation('pay-cancel-fail'),
    /PAYMENT_LEDGER_PERSISTENCE_FAILED/
  );
} finally {
  StorageEngine.prototype.set = originalSet;
}

console.log('Payment ledger persistence failure suite passed.');
