import type { Order } from '../../types';
import { getSellerScopedOrderView, normalizeSellerUsername } from './sellerOrderAccess';

export interface AuthorizedDisputeOrderContext {
  buyerUsername: string;
  sellerUsername: string;
  amountPi: number;
}

/**
 * Resolve dispute parties and amount only from a server-verified order.
 * A buyer may select a seller only when that seller actually owns an item
 * in the order; the amount is calculated from that seller's line items.
 */
export function getAuthorizedDisputeOrderContext(
  order: Order,
  authenticatedBuyer: unknown,
  requestedSeller: unknown
): AuthorizedDisputeOrderContext | null {
  const buyer = normalizeSellerUsername(authenticatedBuyer);
  const orderBuyer = normalizeSellerUsername(order?.buyerUsername);
  if (!buyer || buyer !== orderBuyer || order?.serverVerified !== true || !String(order?.piPaymentId || '').trim()) {
    return null;
  }

  const items = Array.isArray(order.items) ? order.items : [];
  const sellers = new Map<string, string>();
  for (const item of items) {
    const rawSeller = String(item?.product?.sellerId || '').trim();
    const normalizedSeller = normalizeSellerUsername(rawSeller);
    if (normalizedSeller && !sellers.has(normalizedSeller)) sellers.set(normalizedSeller, rawSeller.replace(/^@/, ''));
  }
  const requested = normalizeSellerUsername(requestedSeller);
  const selectedSeller = requested || (sellers.size === 1 ? [...sellers.keys()][0] : '');
  if (!selectedSeller || !sellers.has(selectedSeller)) return null;

  const sellerView = getSellerScopedOrderView(order, selectedSeller);
  const amountPi = Number(sellerView?.totalPi);
  if (!sellerView || !Number.isFinite(amountPi) || amountPi <= 0) return null;

  return {
    buyerUsername: String(order.buyerUsername).trim().replace(/^@/, ''),
    sellerUsername: sellers.get(selectedSeller)!,
    amountPi
  };
}
