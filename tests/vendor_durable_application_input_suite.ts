import { buildDurableVendorApplicationRecord } from '../api/vendor/apply-durable';

function assert(condition: boolean, message: string) {
  if (!condition) throw new Error(`FAILED: ${message}`);
  console.log(`[PASS] ${message}`);
}

const now = '2026-12-14T12:00:00.000Z';
const result = buildDurableVendorApplicationRecord({
  existing: { id: 'VAPP-OLD', createdAt: '2026-01-01T00:00:00.000Z', complianceReviewNote: 'server-only' },
  body: {
    pioneerUsername: 'attacker',
    pioneerUid: 'attacker-uid',
    role: 'PLATFORM_ADMIN',
    roles: ['PLATFORM_ADMIN'],
    status: 'APPROVED',
    verificationStatus: 'Verified',
    sellerStatus: 'Active',
    isAuthorizedAdmin: true,
    merchantId: 'forged-merchant',
    createdAt: '1999-01-01T00:00:00.000Z',
    updatedAt: '1999-01-01T00:00:00.000Z',
    storeName: 'Example Store',
    sellerType: 'business',
    country: 'Nigeria',
    countryCode: 'NG',
    contactEmail: 'seller@example.com',
    contactPhone: '+2348000000000',
    categoriesToSell: ['physical', 'PLATFORM_ADMIN'],
    policies: { returnRefundPolicy: 'Returns accepted', deliveryShippingPolicy: 'Ships in 2 days', internalApproval: true },
    documents: [{
      type: 'national_id',
      fileUrl: 'private://vendor-documents/0123456789abcdef0123456789abcdef',
      name: '../identity.pdf',
      owner: 'attacker',
      approved: true,
      storageKey: 'forged-key'
    }]
  },
  user: { username: 'seller_one', piUid: 'verified-pi-uid', id: 'internal-user-id' },
  effectiveUsername: 'seller_one',
  documents: [{
    type: 'national_id',
    fileUrl: 'private://vendor-documents/0123456789abcdef0123456789abcdef',
    name: '../identity.pdf',
    owner: 'attacker',
    approved: true,
    storageKey: 'forged-key'
  }],
  categoriesToSell: ['physical', 'PLATFORM_ADMIN'],
  storeName: 'Example Store',
  contactEmail: 'seller@example.com',
  country: 'Nigeria',
  returnRefundPolicy: 'Returns accepted',
  deliveryShippingPolicy: 'Ships in 2 days',
  pstpAgreementAccepted: true,
  now
});

assert(result.status === 'PENDING_REVIEW', 'client cannot set application status to APPROVED');
assert(result.verificationStatus === 'Pending Verification', 'client cannot forge verification status');
assert(result.sellerStatus === 'Probation', 'client cannot activate seller status');
assert(result.pioneerUsername === 'seller_one', 'authenticated username is authoritative');
assert(result.pioneerUid === 'verified-pi-uid', 'verified Pi UID is authoritative');
const withoutPiUid = buildDurableVendorApplicationRecord({
  existing: null, body: {}, user: { username: 'seller_two', id: 'internal-only-id' },
  effectiveUsername: 'seller_two', documents: [], categoriesToSell: [],
  storeName: 'Store', contactEmail: 'two@example.com', country: 'Nigeria',
  returnRefundPolicy: 'Returns accepted', deliveryShippingPolicy: 'Ships in 2 days',
  pstpAgreementAccepted: true, now
});
assert(withoutPiUid.pioneerUid === undefined, 'internal user ID is never misrepresented as a Pi UID');
assert(!('role' in result) && !('roles' in result) && !('isAuthorizedAdmin' in result), 'privilege fields are not copied from request');
assert(!('merchantId' in result), 'unknown top-level fields are discarded');
assert(result.id === 'VAPP-OLD' && result.createdAt === '2026-01-01T00:00:00.000Z', 'server-owned existing identity and creation timestamp are preserved');
assert(result.updatedAt === now, 'update timestamp is server-generated');
assert(result.categoriesToSell.length === 1 && result.categoriesToSell[0] === 'physical', 'unknown category values are discarded');
assert(!('internalApproval' in result.policies), 'unknown policy fields are discarded');
assert(result.documents.length === 1 && !('owner' in result.documents[0]) && !('approved' in result.documents[0]) && !('storageKey' in result.documents[0]), 'nested document metadata is allowlisted');
assert(result.documents[0].docType === 'national_id', 'authenticated national_id type is preserved for later AES-GCM compliance verification');
const aliasTypeResult = buildDurableVendorApplicationRecord({
  existing: null, body: {}, user: { username: 'seller_three', piUid: 'pi-uid-three' },
  effectiveUsername: 'seller_three',
  documents: [
    { type: 'business_cert', fileUrl: 'private://vendor-documents/0123456789abcdef0123456789abcdef' },
    { type: 'utility_bill', fileUrl: 'private://vendor-documents/1123456789abcdef0123456789abcdef' }
  ],
  categoriesToSell: ['physical'], storeName: 'Store', contactEmail: 'three@example.com',
  country: 'Nigeria', returnRefundPolicy: 'Returns accepted',
  deliveryShippingPolicy: 'Ships in 2 days', pstpAgreementAccepted: true, now
});
assert(aliasTypeResult.documents[0].docType === 'business_cert', 'business_cert metadata is not rewritten as business_registration');
assert(aliasTypeResult.documents[1].docType === 'utility_bill', 'utility_bill metadata is not rewritten as address_proof');
assert(result.documents[0].fileName === '.._identity.pdf', 'document filename path separators are neutralized');
assert(result.documents[0].fileUrl === 'private://vendor-documents/0123456789abcdef0123456789abcdef', 'verified private document reference is retained');
assert(result.complianceReviewNote === 'server-only', 'trusted server-side compliance metadata is preserved on resubmission');

console.log('Durable vendor application input security tests passed.');
