import assert from 'node:assert/strict';
import type { Order } from '../src/types';
import type { PaymentLedgerEntity } from '../src/server/db/types';
import { reconcileVerifiedOrderPaymentLedger } from '../src/server/services/PaymentLedgerReconciliation';

function makeRecord(paymentId: string, orderId?: string, txid?: string, status: PaymentLedgerEntity['status'] = 'APPROVED'): PaymentLedgerEntity {
  const now = new Date().toISOString();
  return { paymentId, orderId, txid, status, approvalStatus: 'APPROVED', completionStatus: status === 'COMPLETED' ? 'COMPLETED' : 'PENDING', timestamp: Date.now(), createdAt: now, updatedAt: now };
}
function store(initial: PaymentLedgerEntity[] = []) {
  const records = new Map(initial.map((record) => [record.paymentId, record]));
  return {
    findByPaymentId: async (id: string) => records.get(id) || null,
    findByTxid: async (txid: string) => [...records.values()].find((record) => record.txid === txid) || null,
    recordApproval: async (id: string, metadata?: Record<string, any>) => {
      const record = makeRecord(id, metadata?.orderId, undefined, 'APPROVED');
      Object.assign(record, metadata);
      records.set(id, record);
      return record;
    },
    recordCompletion: async (id: string, txid: string, metadata?: Record<string, any>) => {
      const record = makeRecord(id, metadata?.orderId, txid, 'COMPLETED');
      Object.assign(record, metadata);
      records.set(id, record);
      return record;
    }
  };
}
const order = {
  id: 'ord_1', serverVerified: true, piPaymentId: 'pay_1', piTxid: 'tx_1',
  buyerUsername: 'buyer', totalPi: 3.25
} as Pick<Order, 'id' | 'serverVerified' | 'piPaymentId' | 'piTxid' | 'buyerUsername' | 'totalPi'>;

const recoveredStore = store();
const recovered = await reconcileVerifiedOrderPaymentLedger(order, recoveredStore);
assert.equal(recovered.status, 'COMPLETED');
assert.equal(recovered.orderId, order.id);
assert.equal(recovered.txid, order.piTxid);
assert.equal(await reconcileVerifiedOrderPaymentLedger(order, recoveredStore), recovered, 'reconciliation is idempotent');

await assert.rejects(
  reconcileVerifiedOrderPaymentLedger({ ...order, serverVerified: false }, store()),
  /ORDER_PAYMENT_NOT_SERVER_VERIFIED/
);
await assert.rejects(
  reconcileVerifiedOrderPaymentLedger(order, store([makeRecord('pay_1', 'ord_other')])),
  /PI_PAYMENT_ALREADY_BOUND_TO_ORDER/
);
await assert.rejects(
  reconcileVerifiedOrderPaymentLedger(order, store([makeRecord('pay_other', 'ord_other', 'tx_1')])),
  /PI_TRANSACTION_ALREADY_USED/
);
await assert.rejects(
  reconcileVerifiedOrderPaymentLedger(order, store([makeRecord('pay_1', 'ord_1', 'tx_old')])),
  /PI_TRANSACTION_LEDGER_CONFLICT/
);

const approvalOrder = { ...order, piTxid: undefined };
const approval = await reconcileVerifiedOrderPaymentLedger(approvalOrder, store());
assert.equal(approval.status, 'APPROVED');
console.log('Verified order payment ledger reconciliation suite passed.');
