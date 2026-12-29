export type SellerIdentity = {
  username?: unknown;
  piUid?: unknown;
  uid?: unknown;
  id?: unknown;
};

export type MerchantApplication = {
  status?: unknown;
  verificationStatus?: unknown;
  sellerStatus?: unknown;
  pstpAgreementAccepted?: unknown;
  pioneerUsername?: unknown;
  pioneerUid?: unknown;
};

export function normalizeSellerUsername(value: unknown): string {
  return String(value || '').trim().replace(/^@/, '').toLowerCase();
}

export function isApprovedActiveMerchantForUser(
  application: MerchantApplication,
  user: SellerIdentity
): boolean {
  if (
    application?.status !== 'APPROVED' ||
    application?.verificationStatus !== 'Verified' ||
    application?.sellerStatus !== 'Active' ||
    application?.pstpAgreementAccepted !== true
  ) return false;

  const username = normalizeSellerUsername(user?.username);
  const applicationUsername = normalizeSellerUsername(application?.pioneerUsername);
  // When an application has a verified Pi UID, it is authoritative. A matching
  // display username must never override a conflicting or missing Pi UID.
  const applicationPiUid = String(application?.pioneerUid || '').trim();
  const verifiedPiUid = String(user?.piUid || '').trim();

  if (applicationPiUid) {
    return Boolean(verifiedPiUid && verifiedPiUid === applicationPiUid);
  }

  // Legacy applications without a persisted Pi UID may use the normalized
  // username as a compatibility fallback until they are re-verified.
  return Boolean(username && applicationUsername && username === applicationUsername);
}

export function getSellerOwnedItems<T extends { product?: { sellerId?: unknown } }>(
  items: T[] | undefined,
  sellerUsername: unknown
): T[] {
  const seller = normalizeSellerUsername(sellerUsername);
  if (!seller || !Array.isArray(items)) return [];
  return items.filter(
    (item) => normalizeSellerUsername(item?.product?.sellerId) === seller
  );
}

/** Shared order-level fulfillment is safe only when every line belongs to one seller. */
export function isSingleSellerOrder(order: { items?: Array<{ product?: { sellerId?: unknown } }> }): boolean {
  if (!Array.isArray(order?.items) || order.items.length === 0) return false;
  const sellers = order.items.map((item) => normalizeSellerUsername(item?.product?.sellerId));
  return sellers.every(Boolean) && new Set(sellers).size === 1;
}


import type { Order } from '../../types';

/** Build the redacted order projection shared by seller GET and fulfillment PATCH. */
export function getSellerScopedOrderView(order: Order, sellerUsername: unknown): Order | null {
  const seller = normalizeSellerUsername(sellerUsername);
  if (!seller) return null;
  const sellerItems = (Array.isArray(order.items) ? order.items : []).filter(
    (item) => normalizeSellerUsername(item.product?.sellerId) === seller
  );
  if (!sellerItems.length) return null;

  const sellerSubtotal = sellerItems.reduce((sum, item) => {
    const discountPercent = Number(item.product?.discountPercent || 0);
    const discountMultiplier = Number.isFinite(discountPercent) && discountPercent > 0
      ? Math.max(0, 1 - discountPercent / 100)
      : 1;
    const canonicalVariant = Array.isArray(item.product?.variants)
      ? item.product.variants.find((variant) => variant.id === item.selectedVariant)
      : undefined;
    const unitPrice = (Number(item.product?.pricePi || 0) * discountMultiplier) +
      Number(canonicalVariant?.priceDeltaPi || 0);
    return sum + (Number.isFinite(unitPrice) ? unitPrice : 0) * Math.max(0, Number(item.quantity) || 0);
  }, 0);
  const sellerTotalPi = Number(sellerSubtotal.toFixed(12));
  // Never spread the checkout-wide order: it contains other sellers' data,
  // buyer PII, payment identifiers, digital delivery secrets, and global audit data.
  const sellerProductIds = new Set(
    sellerItems.map((item) => String(item.product?.id || '')).filter(Boolean)
  );
  const sellerDeliveries = (Array.isArray(order.digitalDeliveries) ? order.digitalDeliveries : [])
    .filter((delivery) => sellerProductIds.has(String(delivery.productId || '')));
  return {
    id: order.id,
    buyerUsername: order.buyerUsername,
    items: sellerItems,
    subtotalPi: sellerTotalPi,
    discountPi: 0,
    shippingPi: 0,
    totalPi: sellerTotalPi,
    escrowStatus: order.escrowStatus,
    pstpStatus: order.pstpStatus,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
    // Delivery credentials are scoped to this seller's product IDs only.
    ...(sellerDeliveries.length ? { digitalDeliveries: sellerDeliveries } : {}),
    // A global timeline cannot safely be attributed to one seller.
    timeline: []
  } as Order;
}
