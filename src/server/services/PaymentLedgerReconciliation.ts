import type { Order } from '../../types';
import type { PaymentLedgerEntity } from '../db/types';

export interface PaymentLedgerReconciliationStore {
  findByPaymentId(paymentId: string): Promise<PaymentLedgerEntity | null>;
  findByTxid(txid: string): Promise<PaymentLedgerEntity | null>;
  recordApproval(paymentId: string, metadata?: Record<string, any>): Promise<PaymentLedgerEntity>;
  recordCompletion(paymentId: string, txid: string, metadata?: Record<string, any>): Promise<PaymentLedgerEntity>;
}

/**
 * Rebuilds the ledger projection from an order that the server has already
 * marked verified. The order is the durable source of truth for this recovery
 * path; callers must never pass client-supplied verification fields.
 */
export async function reconcileVerifiedOrderPaymentLedger(
  order: Pick<Order, 'id' | 'serverVerified' | 'piPaymentId' | 'piTxid' | 'buyerUsername' | 'totalPi'>,
  store: PaymentLedgerReconciliationStore
): Promise<PaymentLedgerEntity> {
  if (order.serverVerified !== true) throw new Error('ORDER_PAYMENT_NOT_SERVER_VERIFIED');
  const paymentId = String(order.piPaymentId || '').trim();
  if (!paymentId) throw new Error('VERIFIED_ORDER_PAYMENT_ID_MISSING');

  const existing = await store.findByPaymentId(paymentId);
  if (existing?.orderId && existing.orderId !== order.id) {
    throw new Error('PI_PAYMENT_ALREADY_BOUND_TO_ORDER');
  }

  const txid = String(order.piTxid || '').trim();
  if (txid) {
    const txRecord = await store.findByTxid(txid);
    if (txRecord?.paymentId && txRecord.paymentId !== paymentId) {
      throw new Error('PI_TRANSACTION_ALREADY_USED');
    }
    if (existing?.txid && existing.txid !== txid) {
      throw new Error('PI_TRANSACTION_LEDGER_CONFLICT');
    }
  }

  if (existing?.status === 'COMPLETED' && (!txid || existing.txid === txid)) {
    return existing;
  }

  const metadata = {
    orderId: order.id,
    buyerUsername: order.buyerUsername,
    amountPi: order.totalPi
  };
  return txid
    ? await store.recordCompletion(paymentId, txid, metadata)
    : await store.recordApproval(paymentId, metadata);
}
