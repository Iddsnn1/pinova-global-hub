import {
  getSellerOwnedItems,
  getSellerScopedOrderView,
  isApprovedActiveMerchantForUser,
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



const mixedOrder = {
  id: 'mixed-order-1',
  buyerUsername: 'buyer',
  items: [
    { product: { id: 'a-1', sellerId: '@SellerA', pricePi: 10, discountPercent: 10 }, quantity: 2 },
    { product: { id: 'b-1', sellerId: 'SellerB', pricePi: 100 }, quantity: 3 },
    { product: { id: 'a-2', sellerId: 'sellera', pricePi: 5 }, quantity: 1, customDetails: { variant: { priceDeltaPi: 2 } } },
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
  timeline: [],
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
assert(
  sellerAView?.discountPi === 0 && sellerAView?.shippingPi === 0 && sellerAView?.promoCode === undefined,
  'Seller-scoped projection removes checkout-wide discount, shipping, and promotion metadata'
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
