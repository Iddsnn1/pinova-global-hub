export interface PromoCartItem {
  sellerId: unknown;
  pricePi: unknown;
  discountPercent?: unknown;
  quantity: unknown;
  variantPriceDeltaPi?: unknown;
}

export interface PromoResolution {
  ok: true;
  sellerUsername: string;
  eligibleSubtotal: number;
  discountPi: number;
  error?: never;
}

export interface PromoRejection {
  ok: false;
  error:
    | 'INVALID_OR_EXPIRED_PROMO'
    | 'AMBIGUOUS_PROMO_CODE'
    | 'PROMO_MINIMUM_SPEND_NOT_MET';
}

function normalizeUsername(value: unknown): string {
  return String(value || '').trim().replace(/^@/, '').toLowerCase();
}

export function resolveCartPromo(
  items: PromoCartItem[],
  applications: any[],
  rawCode: unknown,
  nowMs: number = Date.now()
): PromoResolution | PromoRejection {
  const code = String(rawCode || '').trim().toUpperCase();
  if (!code) return { ok: false, error: 'INVALID_OR_EXPIRED_PROMO' };

  const cartSellers = new Set(items.map((item) => normalizeUsername(item.sellerId)).filter(Boolean));
  const matches = applications.flatMap((app: any) => {
    const sellerUsername = normalizeUsername(app?.pioneerUsername);
    if (
      app?.status !== 'APPROVED' ||
      app?.verificationStatus !== 'Verified' ||
      app?.sellerStatus !== 'Active' ||
      app?.pstpAgreementAccepted !== true ||
      !sellerUsername ||
      !cartSellers.has(sellerUsername) ||
      !Array.isArray(app?.promos)
    ) return [];

    return app.promos
      .filter((promo: any) => {
        const discountPercent = Number(promo?.discountPercent);
        const minPurchasePi = Number(promo?.minPurchasePi);
        const expiresAtMs = Date.parse(String(promo?.expiresAt || ''));
        return promo?.active === true &&
          String(promo.code || '').trim().toUpperCase() === code &&
          Number.isFinite(discountPercent) && discountPercent >= 1 && discountPercent <= 100 &&
          Number.isFinite(minPurchasePi) && minPurchasePi >= 0 &&
          Number.isFinite(expiresAtMs) && expiresAtMs > nowMs;
      })
      .map((promo: any) => ({ promo, sellerUsername }));
  });

  if (matches.length === 0) return { ok: false, error: 'INVALID_OR_EXPIRED_PROMO' };
  if (matches.length > 1) return { ok: false, error: 'AMBIGUOUS_PROMO_CODE' };

  const match = matches[0];
  const eligibleSubtotal = items.reduce((sum, item) => {
    if (normalizeUsername(item.sellerId) !== match.sellerUsername) return sum;
    const pricePi = Number(item.pricePi);
    const quantity = Number(item.quantity);
    const variantDelta = Number(item.variantPriceDeltaPi || 0);
    const discountPercent = Number(item.discountPercent || 0);
    if (
      !Number.isFinite(pricePi) || pricePi < 0 ||
      !Number.isFinite(quantity) || quantity < 1 ||
      !Number.isFinite(variantDelta) ||
      !Number.isFinite(discountPercent) || discountPercent < 0 || discountPercent > 100
    ) return sum;
    const discountMultiplier = 1 - discountPercent / 100;
    return sum + ((pricePi * discountMultiplier) + variantDelta) * quantity;
  }, 0);

  if (eligibleSubtotal < Number(match.promo.minPurchasePi)) {
    return { ok: false, error: 'PROMO_MINIMUM_SPEND_NOT_MET' };
  }

  const discountPi = Math.min(
    eligibleSubtotal,
    eligibleSubtotal * (Number(match.promo.discountPercent) / 100)
  );
  return { ok: true, sellerUsername: match.sellerUsername, eligibleSubtotal, discountPi };
}
