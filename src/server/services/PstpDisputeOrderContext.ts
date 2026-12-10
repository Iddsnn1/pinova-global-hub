import type { Order } from '../../types';

export interface PstpDisputeOrderContext {
  orderId: string;
  buyerUsername: string;
  sellerUsername: string;
  amountPi: number;
}

function normalizeUsername(value: unknown): string {
  return String(value || '').trim().replace(/^@/, '').toLowerCase();
}

/**
 * Derive dispute ownership exclusively from the server-loaded durable order.
 * Checkout constructs each item snapshot from getDurableProduct(); the browser
 * only submits product IDs and quantities. Mixed-seller orders are rejected
 * because one dispute record has exactly one seller and one amount.
 */
export function resolvePstpDisputeOrderContext(
  order: Order | null | undefined,
  authenticatedUsername: string
): PstpDisputeOrderContext {
  if (!order || !order.id?.trim() || order.isDeleted === true) {
    throw new Error('PSTP_ORDER_NOT_FOUND');
  }

  const buyer = normalizeUsername(order.buyerUsername);
  const actor = normalizeUsername(authenticatedUsername);
  if (!actor || !buyer || actor !== buyer) {
    throw new Error('PSTP_ORDER_BUYER_MISMATCH');
  }

  if (order.serverVerified !== true) {
    throw new Error('PSTP_ORDER_PAYMENT_NOT_VERIFIED');
  }

  const amountPi = Number(order.totalPi);
  if (!Number.isFinite(amountPi) || amountPi <= 0) {
    throw new Error('PSTP_ORDER_AMOUNT_INVALID');
  }

  if (!Array.isArray(order.items) || order.items.length === 0) {
    throw new Error('PSTP_ORDER_ITEMS_MISSING');
  }

  const sellers = new Map<string, string>();
  for (const item of order.items) {
    const rawSeller = String(item?.product?.sellerId || '').trim().replace(/^@/, '');
    const key = normalizeUsername(rawSeller);
    if (!key) throw new Error('PSTP_ORDER_SELLER_IDENTITY_MISSING');
    sellers.set(key, rawSeller);
  }

  if (sellers.size !== 1) {
    throw new Error('PSTP_MULTI_SELLER_ORDER_REQUIRES_SEPARATE_CASES');
  }

  return {
    orderId: order.id,
    buyerUsername: order.buyerUsername.trim(),
    sellerUsername: [...sellers.values()][0],
    amountPi
  };
}
