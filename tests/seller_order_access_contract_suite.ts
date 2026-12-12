import {
  getSellerOwnedItems,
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

console.log(`Seller order access contract result: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
