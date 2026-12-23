/**
 * Pi order settlement comparison.
 *
 * PiNova persists reference/payment amounts to 12 decimal places. Compare at
 * that same precision rather than accepting a broad 1e-7 tolerance.
 */
export function matchesPiAmountAt12Decimals(actual: unknown, expected: unknown): boolean {
  const actualAmount = typeof actual === 'number' ? actual : Number(actual);
  const expectedAmount = typeof expected === 'number' ? expected : Number(expected);
  if (!Number.isFinite(actualAmount) || !Number.isFinite(expectedAmount)) return false;
  if (actualAmount <= 0 || expectedAmount <= 0) return false;
  return Math.round(actualAmount * 1e12) === Math.round(expectedAmount * 1e12);
}

/**
 * Settlement transaction identifiers must come only from the authoritative
 * Pi platform verification response. Never use a client-request body fallback.
 */
export function getPiAuthoritativeTransactionId(paymentData: unknown): string {
  if (!paymentData || typeof paymentData !== 'object') return '';
  const data = paymentData as {
    transaction?: { txid?: unknown; hash?: unknown } | null;
  };
  const candidate = data.transaction?.txid || data.transaction?.hash || '';
  return typeof candidate === 'string' || typeof candidate === 'number'
    ? String(candidate).trim()
    : '';
}

/**
 * Resolve cancellation flags from Pi's authoritative PaymentDTO.
 * Completed payments take precedence over cancellation flags so they cannot
 * be downgraded by stale or contradictory status payloads.
 */
export function getPiPaymentCancellationState(paymentData: unknown): 'completed' | 'cancelled' | 'not_cancelled' {
  if (!paymentData || typeof paymentData !== 'object') return 'not_cancelled';
  const status = (paymentData as { status?: { developer_completed?: unknown; cancelled?: unknown; user_cancelled?: unknown } }).status;
  if (status?.developer_completed === true) return 'completed';
  if (status?.cancelled === true || status?.user_cancelled === true) return 'cancelled';
  return 'not_cancelled';
}


/**
 * A payment is eligible for settlement only when Pi confirms both developer
 * completion and transaction verification, with no cancellation flag set.
 */
export function isPiPaymentVerifiedAndNotCancelled(paymentData: unknown): boolean {
  if (!paymentData || typeof paymentData !== 'object') return false;
  const data = paymentData as {
    status?: { developer_completed?: unknown; cancelled?: unknown; user_cancelled?: unknown };
    transaction?: { verified?: unknown };
  };
  return data.status?.developer_completed === true
    && data.transaction?.verified === true
    && data.status?.cancelled !== true
    && data.status?.user_cancelled !== true;
}
