export type CompletedPaymentReplayResult =
  | { ok: true; txid: string }
  | { ok: false; error: 'PI_COMPLETION_TXID_UNAVAILABLE' | 'PI_TRANSACTION_ID_MISMATCH' };

/**
 * A completed payment can only be replayed when the caller supplies the exact
 * transaction ID already persisted for that payment. Missing historical IDs
 * fail closed rather than treating a caller-supplied ID as authoritative.
 */
export function validateCompletedPaymentReplay(
  persistedTxid: string | null | undefined,
  requestedTxid: string
): CompletedPaymentReplayResult {
  const original = typeof persistedTxid === 'string' ? persistedTxid.trim() : '';
  const requested = typeof requestedTxid === 'string' ? requestedTxid.trim() : '';

  if (!original) {
    return { ok: false, error: 'PI_COMPLETION_TXID_UNAVAILABLE' };
  }
  if (!requested || original !== requested) {
    return { ok: false, error: 'PI_TRANSACTION_ID_MISMATCH' };
  }
  return { ok: true, txid: original };
}
