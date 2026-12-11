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

  const usernames = new Set(
    [user?.username].filter(Boolean).map(normalizeSellerUsername)
  );
  const uids = new Set(
    [user?.piUid, user?.uid, user?.id]
      .filter(Boolean)
      .map((value) => String(value).trim())
      .filter(Boolean)
  );

  return (
    (!!application?.pioneerUsername &&
      usernames.has(normalizeSellerUsername(application.pioneerUsername))) ||
    (!!application?.pioneerUid &&
      uids.has(String(application.pioneerUid).trim()))
  );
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
