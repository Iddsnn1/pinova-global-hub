import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'pinova-payment-ledger-'));
process.env.PINOVA_DATA_DIR = dataDir;
delete process.env.DATABASE_URL;
process.env.NODE_ENV = 'test';

const { PaymentLedgerRepository } = await import('../src/server/db/repositories/PaymentLedgerRepository');
const repo = new PaymentLedgerRepository();

try {
  const approved = await repo.recordApproval('payment-a', { orderId: 'order-a', amountPi: 3.5 });
  assert.equal(approved.status, 'APPROVED');
  assert.equal((await repo.findByPaymentId('payment-a'))?.orderId, 'order-a');

  const completed = await repo.recordCompletion('payment-a', 'txid-a');
  assert.equal(completed.status, 'COMPLETED');
  assert.equal(completed.txid, 'txid-a');

  await assert.rejects(
    () => repo.recordCompletion('payment-a', 'txid-different'),
    /PAYMENT_COMPLETION_TXID_CONFLICT/
  );
  await assert.rejects(
    () => repo.recordCompletion('payment-b', 'txid-a'),
    /PI_TRANSACTION_ALREADY_USED/
  );

  const replay = await repo.findByPaymentId('payment-a');
  assert.equal(replay?.txid, 'txid-a');
  assert.equal(await repo.count(), 1);

  console.log('PASS payment ledger repository: approval, completion, immutable txid, duplicate txid, lookup and count');
} finally {
  rmSync(dataDir, { recursive: true, force: true });
}
