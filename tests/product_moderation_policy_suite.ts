import { isProductPubliclyVisible, pendingProductModeration, reviewedProductModeration } from '../src/server/services/ProductModerationPolicy';
import { hasProductModerationRole, resolveProductModerationRoute } from '../src/server/services/ProductModerationRoutePolicy';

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


const collectionRoute = resolveProductModerationRoute('/api/admin/products/moderation');
assert(collectionRoute?.kind === 'collection', 'Admin moderation collection route should resolve');

const itemRoute = resolveProductModerationRoute('/api/admin/products/prd_123_abc/moderation');
assert(itemRoute?.kind === 'item' && itemRoute.id === 'prd_123_abc', 'Admin item route should resolve a safe product ID');

const rewrittenRoute = resolveProductModerationRoute('/api?__path=%2Fadmin%2Fproducts%2Fprd_123_abc%2Fmoderation');
assert(rewrittenRoute?.kind === 'item' && rewrittenRoute.id === 'prd_123_abc', 'Vercel __path rewrite should resolve the moderation item route');

const encodedSlashRoute = resolveProductModerationRoute('/api/admin/products/a%2Fb/moderation');
assert(encodedSlashRoute?.kind === 'invalid', 'Encoded path separators must not be accepted in product IDs');

const unrelatedRoute = resolveProductModerationRoute('/api/products');
assert(unrelatedRoute === null, 'Unrelated API routes must not be captured by moderation routing');

assert(hasProductModerationRole(['PLATFORM_ADMIN']), 'Platform admin should be allowed to moderate');
assert(hasProductModerationRole(['COMPLIANCE_OFFICER']), 'Compliance officer should be allowed to moderate');
assert(hasProductModerationRole(['COMPLIANCE_ADMIN']), 'Compliance admin should be allowed to moderate');
assert(!hasProductModerationRole(['MERCHANT']), 'Merchant role must not moderate products');
assert(!hasProductModerationRole('PLATFORM_ADMIN'), 'Non-array role claims must be rejected');

console.log('Product moderation policy suite: PASS');
