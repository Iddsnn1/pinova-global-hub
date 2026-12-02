import { isProductPubliclyVisible, pendingProductModeration, reviewedProductModeration } from '../src/server/services/ProductModerationPolicy';

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

const pending = pendingProductModeration(4);
assert(pending.isActive === false, 'New listings must not be active before moderation');
assert(pending.moderationStatus === 'PENDING_REVIEW', 'New listings must enter pending review');
assert(pending.availabilityStatus === 'in_stock', 'Pending listings retain stock availability metadata');

const zeroStock = pendingProductModeration(0);
assert(zeroStock.isActive === false && zeroStock.availabilityStatus === 'out_of_stock', 'Zero-stock pending listing must remain inactive');

const approved = reviewedProductModeration(3, 'APPROVED');
assert(approved.isActive === true && approved.moderationStatus === 'APPROVED', 'Approved in-stock listing can become active');
const rejected = reviewedProductModeration(3, 'REJECTED');
assert(rejected.isActive === false && rejected.moderationStatus === 'REJECTED', 'Rejected listing must remain inactive');
const approvedNoStock = reviewedProductModeration(0, 'APPROVED');
assert(approvedNoStock.isActive === false, 'Approval must not activate a zero-stock listing');

assert(isProductPubliclyVisible({ isActive: true, moderationStatus: 'APPROVED' }), 'Approved active listing should be public');
assert(!isProductPubliclyVisible({ isActive: true, moderationStatus: 'PENDING_REVIEW' }), 'Pending listing must not be public');
assert(!isProductPubliclyVisible({ isActive: true, moderationStatus: 'REJECTED' }), 'Rejected listing must not be public');
assert(!isProductPubliclyVisible({ isActive: true, moderationStatus: 'APPROVED', isDeleted: true }), 'Deleted listing must not be public');
assert(!isProductPubliclyVisible({ isActive: false, moderationStatus: 'APPROVED' }), 'Inactive listing must not be public');

console.log('Product moderation policy suite: PASS');
