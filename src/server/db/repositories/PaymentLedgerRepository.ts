import { getNeonSql, neonDatabaseEnabled } from '../NeonDatabase';
import type { PaymentLedgerEntity } from '../types';

type SqlProvider = () => any;
type EnabledProvider = () => boolean;

function parseMetadata(value: unknown): Record<string, any> {
  if (typeof value === 'string') {
    try { return JSON.parse(value) as Record<string, any>; } catch { return {}; }
  }
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, any>
    : {};
}

function mapPaymentLedgerRow(row: any): PaymentLedgerEntity {
  return {
    paymentId: String(row.payment_id),
    orderId: row.order_id == null ? undefined : String(row.order_id),
    buyerUsername: row.buyer_username == null ? undefined : String(row.buyer_username),
    sellerName: row.seller_name == null ? undefined : String(row.seller_name),
    amountPi: row.amount_pi == null ? undefined : Number(row.amount_pi),
    txid: row.txid == null ? undefined : String(row.txid),
    status: row.status,
    approvalStatus: row.approval_status,
    completionStatus: row.completion_status,
    idempotencyKey: row.idempotency_key == null ? undefined : String(row.idempotency_key),
    verifiedAt: row.verified_at == null ? undefined : new Date(row.verified_at).toISOString(),
    timestamp: Number(row.timestamp_ms),
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    metadata: parseMetadata(row.metadata)
  };
}

/**
 * Neon-backed payment ledger. There is deliberately no local-file fallback:
 * payment state must be durable and shared across serverless instances.
 */
export class PaymentLedgerRepository {
  private readonly sqlProvider: SqlProvider;
  private readonly enabledProvider: EnabledProvider;

  constructor(sqlProvider: SqlProvider = getNeonSql, enabledProvider: EnabledProvider = neonDatabaseEnabled) {
    this.sqlProvider = sqlProvider;
    this.enabledProvider = enabledProvider;
  }

  private sql() {
    if (!this.enabledProvider()) throw new Error('PAYMENT_LEDGER_STORAGE_UNAVAILABLE');
    return this.sqlProvider();
  }

  public async recordApproval(paymentId: string, metadata?: Record<string, any>): Promise<PaymentLedgerEntity> {
    const cleanPaymentId = String(paymentId || '').trim();
    if (!cleanPaymentId) throw new Error('PAYMENT_ID_REQUIRED');
    const now = new Date();
    const iso = now.toISOString();
    const sql = this.sql();
    const rows = await sql`INSERT INTO public.payment_ledger
      (payment_id, order_id, buyer_username, seller_name, amount_pi, status,
       approval_status, completion_status, idempotency_key, timestamp_ms, metadata, created_at, updated_at)
      VALUES (
        ${cleanPaymentId}, ${metadata?.orderId ?? null}, ${metadata?.buyerUsername ?? null},
        ${metadata?.sellerName ?? null}, ${metadata?.amountPi ?? null}, 'APPROVED',
        'APPROVED', 'PENDING', ${metadata?.idempotencyKey ?? null}, ${now.getTime()},
        ${JSON.stringify(metadata || {})}::jsonb, ${iso}, ${iso}
      )
      ON CONFLICT (payment_id) DO UPDATE SET
        order_id = COALESCE(EXCLUDED.order_id, payment_ledger.order_id),
        buyer_username = COALESCE(EXCLUDED.buyer_username, payment_ledger.buyer_username),
        seller_name = COALESCE(EXCLUDED.seller_name, payment_ledger.seller_name),
        amount_pi = COALESCE(EXCLUDED.amount_pi, payment_ledger.amount_pi),
        status = CASE WHEN payment_ledger.status = 'COMPLETED' THEN 'COMPLETED' ELSE 'APPROVED' END,
        approval_status = 'APPROVED',
        completion_status = CASE WHEN payment_ledger.status = 'COMPLETED' THEN 'COMPLETED' ELSE payment_ledger.completion_status END,
        idempotency_key = COALESCE(EXCLUDED.idempotency_key, payment_ledger.idempotency_key),
        timestamp_ms = EXCLUDED.timestamp_ms,
        metadata = payment_ledger.metadata || EXCLUDED.metadata,
        updated_at = EXCLUDED.updated_at
      WHERE payment_ledger.status <> 'CANCELLED'
        AND (payment_ledger.order_id IS NULL OR EXCLUDED.order_id IS NULL
          OR payment_ledger.order_id = EXCLUDED.order_id)
        AND (payment_ledger.buyer_username IS NULL OR EXCLUDED.buyer_username IS NULL
          OR payment_ledger.buyer_username = EXCLUDED.buyer_username)
        AND (payment_ledger.seller_name IS NULL OR EXCLUDED.seller_name IS NULL
          OR payment_ledger.seller_name = EXCLUDED.seller_name)
        AND (payment_ledger.amount_pi IS NULL OR EXCLUDED.amount_pi IS NULL
          OR payment_ledger.amount_pi = EXCLUDED.amount_pi)
        AND (payment_ledger.idempotency_key IS NULL OR EXCLUDED.idempotency_key IS NULL
          OR payment_ledger.idempotency_key = EXCLUDED.idempotency_key)
      RETURNING *`;
    if (!Array.isArray(rows) || rows.length !== 1) throw new Error('PAYMENT_LEDGER_ORDER_CONFLICT');
    return mapPaymentLedgerRow(rows[0]);
  }

  public async recordCompletion(paymentId: string, txid?: string, metadata?: Record<string, any>): Promise<PaymentLedgerEntity> {
    const cleanPaymentId = String(paymentId || '').trim();
    const cleanTxid = String(txid || '').trim() || null;
    if (!cleanPaymentId) throw new Error('PAYMENT_ID_REQUIRED');
    const now = new Date();
    const iso = now.toISOString();
    const sql = this.sql();
    const rows = await sql`INSERT INTO public.payment_ledger
      (payment_id, order_id, buyer_username, seller_name, amount_pi, txid, status,
       approval_status, completion_status, idempotency_key, verified_at, timestamp_ms, metadata, created_at, updated_at)
      VALUES (
        ${cleanPaymentId}, ${metadata?.orderId ?? null}, ${metadata?.buyerUsername ?? null},
        ${metadata?.sellerName ?? null}, ${metadata?.amountPi ?? null}, ${cleanTxid},
        'COMPLETED', 'APPROVED', 'COMPLETED', ${metadata?.idempotencyKey ?? null},
        ${iso}, ${now.getTime()}, ${JSON.stringify(metadata || {})}::jsonb, ${iso}, ${iso}
      )
      ON CONFLICT (payment_id) DO UPDATE SET
        order_id = COALESCE(EXCLUDED.order_id, payment_ledger.order_id),
        buyer_username = COALESCE(EXCLUDED.buyer_username, payment_ledger.buyer_username),
        seller_name = COALESCE(EXCLUDED.seller_name, payment_ledger.seller_name),
        amount_pi = COALESCE(EXCLUDED.amount_pi, payment_ledger.amount_pi),
        txid = COALESCE(EXCLUDED.txid, payment_ledger.txid),
        status = 'COMPLETED',
        approval_status = 'APPROVED',
        completion_status = 'COMPLETED',
        idempotency_key = COALESCE(EXCLUDED.idempotency_key, payment_ledger.idempotency_key),
        verified_at = COALESCE(payment_ledger.verified_at, EXCLUDED.verified_at),
        timestamp_ms = EXCLUDED.timestamp_ms,
        metadata = payment_ledger.metadata || EXCLUDED.metadata,
        updated_at = EXCLUDED.updated_at
      WHERE payment_ledger.status <> 'CANCELLED'
        AND (payment_ledger.order_id IS NULL OR EXCLUDED.order_id IS NULL OR payment_ledger.order_id = EXCLUDED.order_id)
        AND (payment_ledger.buyer_username IS NULL OR EXCLUDED.buyer_username IS NULL OR payment_ledger.buyer_username = EXCLUDED.buyer_username)
        AND (payment_ledger.seller_name IS NULL OR EXCLUDED.seller_name IS NULL OR payment_ledger.seller_name = EXCLUDED.seller_name)
        AND (payment_ledger.amount_pi IS NULL OR EXCLUDED.amount_pi IS NULL OR payment_ledger.amount_pi = EXCLUDED.amount_pi)
        AND (payment_ledger.idempotency_key IS NULL OR EXCLUDED.idempotency_key IS NULL OR payment_ledger.idempotency_key = EXCLUDED.idempotency_key)
        AND (payment_ledger.txid IS NULL OR EXCLUDED.txid IS NULL OR payment_ledger.txid = EXCLUDED.txid)
      RETURNING *`;
    if (!Array.isArray(rows) || rows.length !== 1) throw new Error('PAYMENT_LEDGER_IDENTITY_CONFLICT');
    return mapPaymentLedgerRow(rows[0]);
  }

  public async recordCancellation(paymentId: string, reason?: string): Promise<PaymentLedgerEntity | null> {
    const cleanPaymentId = String(paymentId || '').trim();
    if (!cleanPaymentId) return null;
    const now = new Date();
    const iso = now.toISOString();
    const sql = this.sql();
    // Persist cancellation even if the callback arrives before an approval row.
    // A completed payment is immutable and must never be downgraded to CANCELLED.
    const rows = await sql`INSERT INTO public.payment_ledger
      (payment_id, status, approval_status, completion_status, timestamp_ms, metadata, created_at, updated_at)
      VALUES (
        ${cleanPaymentId}, 'CANCELLED', 'PENDING', 'PENDING', ${now.getTime()},
        ${JSON.stringify({ cancelReason: reason || 'Confirmed cancelled by Pi Platform' })}::jsonb,
        ${iso}, ${iso}
      )
      ON CONFLICT (payment_id) DO UPDATE SET
        status = 'CANCELLED',
        metadata = payment_ledger.metadata || EXCLUDED.metadata,
        updated_at = EXCLUDED.updated_at,
        timestamp_ms = EXCLUDED.timestamp_ms
      WHERE payment_ledger.status <> 'COMPLETED'
      RETURNING *`;
    return Array.isArray(rows) && rows.length ? mapPaymentLedgerRow(rows[0]) : null;
  }

  public async findByPaymentId(paymentId: string): Promise<PaymentLedgerEntity | null> {
    const sql = this.sql();
    const rows = await sql`SELECT * FROM public.payment_ledger WHERE payment_id = ${String(paymentId || '').trim()} LIMIT 1`;
    return Array.isArray(rows) && rows.length ? mapPaymentLedgerRow(rows[0]) : null;
  }

  public async findByTxid(txid: string): Promise<PaymentLedgerEntity | null> {
    const sql = this.sql();
    const rows = await sql`SELECT * FROM public.payment_ledger WHERE txid = ${String(txid || '').trim()} LIMIT 1`;
    return Array.isArray(rows) && rows.length ? mapPaymentLedgerRow(rows[0]) : null;
  }

  public async findByOrderId(orderId: string): Promise<PaymentLedgerEntity | null> {
    const sql = this.sql();
    const rows = await sql`SELECT * FROM public.payment_ledger WHERE order_id = ${String(orderId || '').trim()} ORDER BY updated_at DESC LIMIT 1`;
    return Array.isArray(rows) && rows.length ? mapPaymentLedgerRow(rows[0]) : null;
  }

  public async getAll(): Promise<PaymentLedgerEntity[]> {
    const sql = this.sql();
    const rows = await sql`SELECT * FROM public.payment_ledger ORDER BY updated_at DESC`;
    return (rows as any[]).map(mapPaymentLedgerRow);
  }

  public async count(): Promise<number> {
    const sql = this.sql();
    const rows = await sql`SELECT COUNT(*)::bigint AS total FROM public.payment_ledger`;
    return Number((rows as any[])?.[0]?.total || 0);
  }
}
