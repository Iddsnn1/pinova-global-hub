import assert from 'node:assert/strict';
import { resolvePstpDisputeOrderContext } from '../src/server/services/PstpDisputeOrderContext';
import type { Order } from '../src/types';

function makeOrder(overrides: Partial<Order> = {}): Order {
  return {
    id: 'ord-test-1',
    buyerUsername: 'Buyer_One',
    items: [
      { product: { id: 'p-1', sellerId: 'Seller_One' } as any, quantity: 1 } as any
    ],
    totalPi: 3,
    escrowStatus: 'approved',
    pstpStatus: 'Payment Verified',
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
    timeline: [],
    serverVerified: true,
    ...overrides
  };
}

function run() {
  const valid = resolvePstpDisputeOrderContext(makeOrder(), 'buyer_one');
  assert.deepEqual(valid, {
    orderId: 'ord-test-1',
    buyerUsername: 'Buyer_One',
    sellerUsername: 'Seller_One',
    amountPi: 3
  });

  assert.equal(resolvePstpDisputeOrderContext(makeOrder(), '@BUYER_ONE').sellerUsername, 'Seller_One');
  assert.throws(() => resolvePstpDisputeOrderContext(makeOrder(), 'attacker'), /PSTP_ORDER_BUYER_MISMATCH/);
  assert.throws(() => resolvePstpDisputeOrderContext(makeOrder({ serverVerified: false }), 'Buyer_One'), /PSTP_ORDER_PAYMENT_NOT_VERIFIED/);
  assert.throws(() => resolvePstpDisputeOrderContext(makeOrder({ isDeleted: true }), 'Buyer_One'), /PSTP_ORDER_NOT_FOUND/);
  assert.throws(() => resolvePstpDisputeOrderContext(makeOrder({ totalPi: 0 }), 'Buyer_One'), /PSTP_ORDER_AMOUNT_INVALID/);
  assert.throws(() => resolvePstpDisputeOrderContext(makeOrder({ items: [] }), 'Buyer_One'), /PSTP_ORDER_ITEMS_MISSING/);
  assert.throws(() => resolvePstpDisputeOrderContext(makeOrder({
    items: [{ product: { id: 'p-1', sellerId: '' } as any, quantity: 1 } as any]
  }), 'Buyer_One'), /PSTP_ORDER_SELLER_IDENTITY_MISSING/);
  assert.throws(() => resolvePstpDisputeOrderContext(makeOrder({
    items: [
      { product: { id: 'p-1', sellerId: 'Seller_One' } as any, quantity: 1 } as any,
      { product: { id: 'p-2', sellerId: 'Seller_Two' } as any, quantity: 1 } as any
    ]
  }), 'Buyer_One'), /PSTP_MULTI_SELLER_ORDER_REQUIRES_SEPARATE_CASES/);

  console.log('PSTP dispute order-context suite: all assertions passed');
}

run();
