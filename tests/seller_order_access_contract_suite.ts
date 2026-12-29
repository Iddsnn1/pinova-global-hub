import {
  getSellerOwnedItems,
  getSellerScopedOrderView,
  isApprovedActiveMerchantForUser,
  isSingleSellerOrder,
  normalizeSellerUsername,
} from '../src/server/security/sellerOrderAccess';

let passed = 0;
let failed = 0;

function assert(condition: boolean, name: string) {
  if (condition) {
    console.log(`  [PASS] ${name}`);
    passed++;
  } else {
    console.error(`  [FAIL] ${name}`);
    failed++;
  }
}

console.log('PINOVA GLOBAL HUB — SELLER ORDER ACCESS CONTRACT SUITE');

const sellerA = { username: '@SellerA', piUid: 'pi-uid-a' };
const sellerB = { username: 'SellerB', piUid: 'pi-uid-b' };
const approvedA = {
  status: 'APPROVED',
  verificationStatus: 'Verified',
  sellerStatus: 'Active',
  pstpAgreementAccepted: true,
  pioneerUsername: 'sellerA',
  pioneerUid: 'pi-uid-a',
};
const mixedItems = [
  { id: 'item-a1', product: { sellerId: '@SellerA' } },
  { id: 'item-b1', product: { sellerId: 'SellerB' } },
  { id: 'item-a2', product: { sellerId: 'sellera' } },
];

assert(normalizeSellerUsername(' @SellerA ') === 'sellera', 'Seller usernames normalize consistently');
assert(isApprovedActiveMerchantForUser(approvedA, sellerA), 'Approved active merchant matches authenticated seller identity');
assert(!isApprovedActiveMerchantForUser(approvedA, sellerB), 'Seller B cannot use Seller A merchant approval');
assert(
  isApprovedActiveMerchantForUser({ ...approvedA, pioneerUsername: 'other', pioneerUid: 'pi-uid-a' }, sellerA),
  'Merchant identity may match the authenticated Pi UID'
);
assert(
  !isApprovedActiveMerchantForUser({ ...approvedA, pioneerUid: 'different-pi-uid' }, sellerA),
  'A matching username cannot override a conflicting verified Pi UID'
);
assert(
  !isApprovedActiveMerchantForUser({ ...approvedA, pioneerUid: 'pi-uid-a' }, { username: 'SellerA' }),
  'A stored verified Pi UID cannot be bypassed by a username-only session'
);
assert(
  isApprovedActiveMerchantForUser({ ...approvedA, pioneerUid: undefined }, { username: 'SellerA' }),
  'Legacy applications without a Pi UID retain the username compatibility path'
);
assert(
  !isApprovedActiveMerchantForUser({ ...approvedA, pioneerUsername: 'other', pioneerUid: 'internal-user-id' }, {
    username: 'SellerA',
    piUid: '',
    uid: 'internal-user-id',
    id: 'internal-user-id'
  }),
  'Internal user IDs and unverified UID aliases cannot impersonate a verified Pi UID'
);
assert(
  !isApprovedActiveMerchantForUser({ ...approvedA, sellerStatus: 'Suspended' }, sellerA),
  'Suspended seller is denied even when identity matches'
);
assert(
  !isApprovedActiveMerchantForUser({ ...approvedA, verificationStatus: 'Pending' }, sellerA),
  'Unverified seller is denied'
);
assert(
  !isApprovedActiveMerchantForUser({ ...approvedA, pstpAgreementAccepted: false }, sellerA),
  'Seller without accepted PSTP agreement is denied'
);
assert(
  getSellerOwnedItems(mixedItems, sellerA.username).map((item) => item.id).join(',') === 'item-a1,item-a2',
  'Seller A receives only Seller A line items in a mixed-seller order'
);
assert(
  getSellerOwnedItems(mixedItems, sellerB.username).map((item) => item.id).join(',') === 'item-b1',
  'Seller B receives only Seller B line items in a mixed-seller order'
);
assert(getSellerOwnedItems(mixedItems, '').length === 0, 'Missing seller identity returns no order items');
assert(getSellerOwnedItems(undefined, sellerA).length === 0, 'Missing item collection returns no order items');
assert(
  isSingleSellerOrder({ items: [{ product: { sellerId: 'SellerA' } }, { product: { sellerId: '@sellera' } }] }),
  'Order-level fulfillment is permitted when all items belong to the same seller'
);
assert(
  !isSingleSellerOrder({ items: [{ product: { sellerId: 'SellerA' } }, { product: { sellerId: 'SellerB' } }] }),
  'Mixed-seller orders are rejected for shared order-level fulfillment'
);
assert(
  !isSingleSellerOrder({ items: [{ product: { sellerId: 'SellerA' } }, { product: {} }] }),
  'Orders with missing seller identity fail closed for shared fulfillment'
);

const mixedOrder = {
  id: 'mixed-order-1',
  buyerUsername: 'buyer',
  items: [
    { product: { id: 'a-1', sellerId: '@SellerA', pricePi: 10, discountPercent: 10 }, quantity: 2 },
    { product: { id: 'b-1', sellerId: 'SellerB', pricePi: 100 }, quantity: 3 },
    { product: { id: 'a-2', sellerId: 'sellera', pricePi: 5, variants: [{ id: 'canonical-v1', priceDeltaPi: 2 }] }, quantity: 1, selectedVariant: 'canonical-v1', customDetails: { variant: { id: 'canonical-v1', priceDeltaPi: 999 } } },
  ],
  subtotalPi: 320,
  discountPi: 15,
  shippingPi: 10,
  promoCode: 'CHECKOUT-WIDE-PROMO',
  totalPi: 315,
  escrowStatus: 'in_escrow',
  pstpStatus: 'Shipped',
  createdAt: '2026-12-12T00:00:00.000Z',
  updatedAt: '2026-12-12T00:00:00.000Z',
  timeline: [{ status: 'Shipped', timestamp: '2026-12-12T01:00:00.000Z', actor: 'sellerB', actorRole: 'seller', note: 'private seller B event' }],
  piPaymentId: 'payment-secret',
  piTxid: 'transaction-secret',
  shippingAddress: { fullName: 'Buyer Name', street: 'Private Street', city: 'Kano', country: 'Nigeria', postalCode: '00000', phone: '+234000000000' },
  trackingNumber: 'GLOBAL-TRACKING',
  carrier: 'DHL',
  disputeReason: 'private dispute details',
  serverVerified: true,
  securityFlag: true,
  digitalDeliveries: [
    { productId: 'a-1', codeOrUrl: 'seller-a-secret', title: 'A delivery' },
    { productId: 'b-1', codeOrUrl: 'seller-b-secret', title: 'B delivery' }
  ]
} as any;

const sellerAView = getSellerScopedOrderView(mixedOrder, '@SellerA');
assert(!!sellerAView, 'Seller A receives a scoped view when the order contains Seller A items');
assert(
  sellerAView?.items.map((item) => item.product.id).join(',') === 'a-1,a-2',
  'Seller-scoped projection excludes every other merchant line item'
);
assert(
  sellerAView?.subtotalPi === 25 && sellerAView?.totalPi === 25,
  'Seller-scoped projection recalculates subtotal and total from own discounted/variant-priced items'
);
const forgedVariantOrder = {
  ...mixedOrder,
  items: [{
    product: { id: 'a-forged', sellerId: 'SellerA', pricePi: 10, variants: [] },
    quantity: 1,
    customDetails: { variant: { id: 'forged', priceDeltaPi: 9999 } }
  }]
} as any;
const forgedVariantView = getSellerScopedOrderView(forgedVariantOrder, 'SellerA');
assert(
  forgedVariantView?.subtotalPi === 10,
  'Seller subtotal ignores buyer-supplied variant price deltas without a canonical product variant'
);
assert(
  sellerAView?.discountPi === 0 && sellerAView?.shippingPi === 0 && sellerAView?.promoCode === undefined,
  'Seller-scoped projection removes checkout-wide discount, shipping, and promotion metadata'
);
assert(
  !('piPaymentId' in (sellerAView || {})) && !('piTxid' in (sellerAView || {})) &&
  !('shippingAddress' in (sellerAView || {})) && !('disputeReason' in (sellerAView || {})) &&
  !('securityFlag' in (sellerAView || {})) && !('serverVerified' in (sellerAView || {})),
  'Seller projection redacts payment identifiers, buyer PII, dispute details, and security flags'
);
assert(
  sellerAView?.digitalDeliveries?.length === 1 && sellerAView.digitalDeliveries[0].codeOrUrl === 'seller-a-secret',
  'Seller projection exposes only digital delivery credentials for its own product IDs'
);
assert(
  sellerAView?.timeline.length === 0 && !('trackingNumber' in (sellerAView || {})) && !('carrier' in (sellerAView || {})),
  'Global timeline and shared tracking metadata are not exposed to an individual seller'
);
assert(
  getSellerScopedOrderView(mixedOrder, 'SellerC') === null,
  'Seller without an item in the order receives no scoped projection'
);
assert(
  getSellerScopedOrderView(mixedOrder, '') === null,
  'Missing seller identity fails closed for order projection'
);

console.log(`Seller order access contract result: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
