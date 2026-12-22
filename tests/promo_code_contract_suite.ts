import { resolveCartPromo } from '../src/server/services/promoCodeContract';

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

const now = Date.parse('2026-12-20T12:00:00.000Z');
const activePromo = {
  code: 'SAVE10',
  active: true,
  discountPercent: 10,
  minPurchasePi: 10,
  expiresAt: '2027-01-01T00:00:00.000Z'
};
const merchantA = {
  pioneerUsername: '@merchant-a',
  status: 'APPROVED',
  verificationStatus: 'Verified',
  sellerStatus: 'Active',
  pstpAgreementAccepted: true,
  promos: [activePromo]
};
const merchantB = {
  pioneerUsername: 'merchant-b',
  status: 'APPROVED',
  verificationStatus: 'Verified',
  sellerStatus: 'Active',
  pstpAgreementAccepted: true,
  promos: [{ ...activePromo, code: 'OTHER20', discountPercent: 20 }]
};

console.log('PINOVA GLOBAL HUB — PROMO CODE CONTRACT SUITE');

const matched = resolveCartPromo([
  { sellerId: '@merchant-a', pricePi: 20, discountPercent: 0, quantity: 1, variantPriceDeltaPi: 0 },
  { sellerId: 'merchant-b', pricePi: 50, discountPercent: 0, quantity: 1, variantPriceDeltaPi: 0 }
], [merchantA, merchantB], ' save10 ', now);
assert(matched.ok && matched.sellerUsername === 'merchant-a', 'Promo is matched to the cart merchant, not another seller');
assert(matched.ok && matched.eligibleSubtotal === 20 && matched.discountPi === 2, 'Discount applies only to the matching merchant subtotal');

const outsider = resolveCartPromo([
  { sellerId: 'merchant-c', pricePi: 50, quantity: 1 }
], [merchantA], 'SAVE10', now);
assert(outsider.ok === false && outsider.error === 'INVALID_OR_EXPIRED_PROMO', 'Promo from a merchant outside the cart is rejected');

const expired = resolveCartPromo([
  { sellerId: 'merchant-a', pricePi: 20, quantity: 1 }
], [{ ...merchantA, promos: [{ ...activePromo, expiresAt: '2026-12-19T00:00:00.000Z' }] }], 'SAVE10', now);
assert(expired.ok === false && expired.error === 'INVALID_OR_EXPIRED_PROMO', 'Expired promo is rejected');

const invalidDiscount = resolveCartPromo([
  { sellerId: 'merchant-a', pricePi: 20, quantity: 1 }
], [{ ...merchantA, promos: [{ ...activePromo, discountPercent: 101 }] }], 'SAVE10', now);
assert(invalidDiscount.ok === false && invalidDiscount.error === 'INVALID_OR_EXPIRED_PROMO', 'Discount above 100 percent is rejected');

const missingAgreement = resolveCartPromo([
  { sellerId: 'merchant-a', pricePi: 20, quantity: 1 }
], [{ ...merchantA, pstpAgreementAccepted: false }], 'SAVE10', now);
assert(missingAgreement.ok === false && missingAgreement.error === 'INVALID_OR_EXPIRED_PROMO', 'Merchant without accepted PSTP agreement cannot apply a promo');

const belowMinimum = resolveCartPromo([
  { sellerId: 'merchant-a', pricePi: 5, quantity: 1 }
], [merchantA], 'SAVE10', now);
assert(belowMinimum.ok === false && belowMinimum.error === 'PROMO_MINIMUM_SPEND_NOT_MET', 'Minimum purchase is calculated against matching seller items');

const duplicateAcrossCart = resolveCartPromo([
  { sellerId: 'merchant-a', pricePi: 20, quantity: 1 },
  { sellerId: 'merchant-b', pricePi: 20, quantity: 1 }
], [merchantA, { ...merchantB, promos: [activePromo] }], 'SAVE10', now);
assert(duplicateAcrossCart.ok === false && duplicateAcrossCart.error === 'AMBIGUOUS_PROMO_CODE', 'Duplicate promo code across cart sellers fails safely');

const variantAndDiscount = resolveCartPromo([
  { sellerId: 'merchant-a', pricePi: 20, discountPercent: 25, quantity: 2, variantPriceDeltaPi: 2 }
], [merchantA], 'SAVE10', now);
assert(
  variantAndDiscount.ok &&
  Math.abs(variantAndDiscount.eligibleSubtotal - 34) < 1e-9 &&
  Math.abs(variantAndDiscount.discountPi - 3.4) < 1e-9,
  'Eligible subtotal uses canonical discounted price and variant delta'
);

console.log(`Promo code contract result: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
