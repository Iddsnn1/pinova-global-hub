import { StorageEngine } from '../StorageEngine';
import { neonDatabaseEnabled, getNeonSql } from '../NeonDatabase';
import { PaymentLedgerEntity } from '../types';
import { piDecimalForStorage } from '../../services/piDecimal';

type Sql = ReturnType<typeof getNeonSql>;

function mapLedger(row: any): PaymentLedgerEntity {
  return {
    paymentId: String(row.payment_id),
    orderId: row.order_id ? String(row.order_id) : undefined,
    buyerUsername: row.buyer_username ? String(row.buyer_username) : undefined,
    sellerName: row.seller_name ? String(row.seller_name) : undefined,
    amountPi: row.amount_pi === null || row.amount_pi === undefined ? undefined : Number(row.amount_pi),
    txid: row.txid ? String(row.txid) : undefined,
    status: row.status,
    approvalStatus: row.approval_status,
    completionStatus: row.completion_status,
    idempotencyKey: row.idempotency_key ? String(row.idempotency_key) : undefined,
    verifiedAt: row.verified_at ? new Date(row.verified_at).toISOString() : undefined,
    timestamp: Number(row.timestamp_ms),
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    metadata: row.metadata && typeof row.metadata === 'object' ? row.metadata : {}
  };
}

/**
 * Payment ledger persistence boundary.
 * Vercel/production uses Neon PostgreSQL; local development without DATABASE_URL
 * retains the file-backed adapter for isolated tests only. Production never falls
 * back to an ephemeral filesystem.
 */
export class PaymentLedgerRepository {
  private engine: StorageEngine<PaymentLedgerEntity> | null = null;
  private sql: Sql | null = null;
  private schemaReady: Promise<void> | null = null;

  constructor(sql?: Sql) {
    if (sql) this.sql = sql;
  }

  private localEngine(): StorageEngine<PaymentLedgerEntity> {
    if (!this.engine) this.engine = new StorageEngine<PaymentLedgerEntity>('payment_ledger', 'paymentId');
    return this.engine;
  }

  private async database(): Promise<Sql | null> {
    if (!this.sql && neonDatabaseEnabled()) this.sql = getNeonSql();
    const isServerless = Boolean(process.env.VERCEL || process.env.VERCEL_ENV || process.env.AWS_LAMBDA_FUNCTION_NAME);
    if (!this.sql && (process.env.NODE_ENV === 'production' || isServerless)) {
      throw new Error('PAYMENT_LEDGER_DURABLE_DATABASE_REQUIRED');
    }
    const sql = this.sql;
    if (!sql) return null;
    if (!this.schemaReady) {
      this.schemaReady = (async () => {
        const rows = await sql`SELECT to_regclass('public.payment_ledger') AS ledger`;
        if (!rows[0]?.ledger) throw new Error('PAYMENT_LEDGER_SCHEMA_NOT_READY');
      })().catch((error) => {
        this.schemaReady = null;
        throw error;
      });
    }
    await this.schemaReady;
    return sql;
  }

  private async persist(record: PaymentLedgerEntity): Promise<PaymentLedgerEntity> {
    const sql = await this.database();
    if (!sql) {
      this.localEngine().set(record.paymentId, record);
      return record;
    }
    try {
      const rows = await sql`
        INSERT INTO payment_ledger (
          payment_id, order_id, buyer_username, seller_name, amount_pi, txid,
          status, approval_status, completion_status, idempotency_key,
          verified_at, timestamp_ms, metadata, created_at, updated_at
        ) VALUES (
          ${record.paymentId}, ${record.orderId || null}, ${record.buyerUsername || null},
          ${record.sellerName || null}, ${record.amountPi === undefined ? null : piDecimalForStorage(record.amountPi)}, ${record.txid || null},
          ${record.status}, ${record.approvalStatus}, ${record.completionStatus},
          ${record.idempotencyKey || null}, ${record.verifiedAt || null},
          ${record.timestamp}, ${JSON.stringify(record.metadata || {})}::jsonb,
          ${record.createdAt}, ${record.updatedAt}
        )
        ON CONFLICT (payment_id) DO UPDATE SET
          order_id = COALESCE(payment_ledger.order_id, EXCLUDED.order_id),
          buyer_username = COALESCE(EXCLUDED.buyer_username, payment_ledger.buyer_username),
          seller_name = COALESCE(EXCLUDED.seller_name, payment_ledger.seller_name),
          amount_pi = COALESCE(EXCLUDED.amount_pi, payment_ledger.amount_pi),
          txid = COALESCE(payment_ledger.txid, EXCLUDED.txid),
          status = CASE
            WHEN payment_ledger.status IN ('COMPLETED', 'CANCELLED') THEN payment_ledger.status
            ELSE EXCLUDED.status
          END,
          approval_status = CASE
            WHEN payment_ledger.approval_status = 'APPROVED' THEN payment_ledger.approval_status
            ELSE EXCLUDED.approval_status
          END,
          completion_status = CASE
            WHEN payment_ledger.completion_status = 'COMPLETED' THEN payment_ledger.completion_status
            ELSE EXCLUDED.completion_status
          END,
          idempotency_key = COALESCE(EXCLUDED.idempotency_key, payment_ledger.idempotency_key),
          verified_at = COALESCE(EXCLUDED.verified_at, payment_ledger.verified_at),
          timestamp_ms = GREATEST(payment_ledger.timestamp_ms, EXCLUDED.timestamp_ms),
          metadata = payment_ledger.metadata || EXCLUDED.metadata,
          updated_at = EXCLUDED.updated_at
        WHERE (
          payment_ledger.txid IS NULL OR EXCLUDED.txid IS NULL OR payment_ledger.txid = EXCLUDED.txid
        )
          AND (
            payment_ledger.order_id IS NULL OR EXCLUDED.order_id IS NULL OR payment_ledger.order_id = EXCLUDED.order_id
          )
          AND payment_ledger.status <> 'CANCELLED'
        RETURNING *
      `;
      if (!rows[0]) throw new Error('PAYMENT_LEDGER_CONFLICT');
      return mapLedger(rows[0]);
    } catch (error: any) {
      if (error?.code === '23505' && String(error?.constraint || '').includes('txid')) {
        throw new Error('PAYMENT_LEDGER_TXID_ALREADY_BOUND');
      }
      throw error;
    }
  }

  public async recordApproval(paymentId: string, metadata?: Record<string, any>): Promise<PaymentLedgerEntity> {
    const existing = await this.findByPaymentId(paymentId);
    if (existing?.status === 'CANCELLED') return existing;
    const now = Date.now();
    const isoDate = new Date(now).toISOString();
    const record: PaymentLedgerEntity = {
      paymentId,
      orderId: metadata?.orderId || existing?.orderId,
      buyerUsername: metadata?.buyerUsername || existing?.buyerUsername,
      sellerName: metadata?.sellerName || existing?.sellerName,
      amountPi: metadata?.amountPi ?? existing?.amountPi,
      txid: existing?.txid,
      status: existing?.status === 'COMPLETED' || existing?.status === 'CANCELLED' ? existing.status : 'APPROVED',
      approvalStatus: 'APPROVED',
      completionStatus: existing?.completionStatus || 'PENDING',
      idempotencyKey: metadata?.idempotencyKey || existing?.idempotencyKey,
      timestamp: now,
      createdAt: existing?.createdAt || isoDate,
      updatedAt: isoDate,
      metadata: { ...(existing?.metadata || {}), ...(metadata || {}) }
    };
    return this.persist(record);
  }

  public async recordCompletion(paymentId: string, txid: string, metadata?: Record<string, any>): Promise<PaymentLedgerEntity> {
    const existing = await this.findByPaymentId(paymentId);
    if (existing?.status === 'CANCELLED') throw new Error('PAYMENT_LEDGER_CANCELLED_CANNOT_COMPLETE');
    if (existing?.txid && txid && existing.txid !== txid) throw new Error('PAYMENT_LEDGER_TXID_MISMATCH');
    const now = Date.now();
    const isoDate = new Date(now).toISOString();
    const record: PaymentLedgerEntity = {
      paymentId,
      orderId: metadata?.orderId || existing?.orderId,
      buyerUsername: metadata?.buyerUsername || existing?.buyerUsername,
      sellerName: metadata?.sellerName || existing?.sellerName,
      amountPi: metadata?.amountPi ?? existing?.amountPi,
      txid: txid || existing?.txid,
      status: 'COMPLETED',
      approvalStatus: 'APPROVED',
      completionStatus: 'COMPLETED',
      verifiedAt: isoDate,
      idempotencyKey: metadata?.idempotencyKey || existing?.idempotencyKey,
      timestamp: now,
      createdAt: existing?.createdAt || isoDate,
      updatedAt: isoDate,
      metadata: { ...(existing?.metadata || {}), ...(metadata || {}) }
    };
    return this.persist(record);
  }

  public async recordCancellation(paymentId: string, reason?: string): Promise<PaymentLedgerEntity | null> {
    const existing = await this.findByPaymentId(paymentId);
    if (!existing) return null;
    if (existing.status === 'COMPLETED' || existing.status === 'CANCELLED') return existing;
    const now = Date.now();
    const isoDate = new Date(now).toISOString();
    const updated: PaymentLedgerEntity = {
      ...existing,
      status: 'CANCELLED',
      updatedAt: isoDate,
      metadata: {
        ...(existing.metadata || {}),
        cancelReason: reason || 'Cancelled by user/system'
      }
    };
    return this.persist(updated);
  }

  public async findByPaymentId(paymentId: string): Promise<PaymentLedgerEntity | null> {
    const sql = await this.database();
    if (!sql) return this.localEngine().get(paymentId);
    const rows = await sql`SELECT * FROM payment_ledger WHERE payment_id = ${paymentId} LIMIT 1`;
    return rows[0] ? mapLedger(rows[0]) : null;
  }

  public async findByTxid(txid: string): Promise<PaymentLedgerEntity | null> {
    const sql = await this.database();
    if (!sql) return this.localEngine().find((payment) => payment.txid === txid);
    const rows = await sql`SELECT * FROM payment_ledger WHERE txid = ${txid} LIMIT 1`;
    return rows[0] ? mapLedger(rows[0]) : null;
  }

  public async findByOrderId(orderId: string): Promise<PaymentLedgerEntity | null> {
    const sql = await this.database();
    if (!sql) return this.localEngine().find((payment) => payment.orderId === orderId);
    const rows = await sql`SELECT * FROM payment_ledger WHERE order_id = ${orderId} ORDER BY updated_at DESC LIMIT 1`;
    return rows[0] ? mapLedger(rows[0]) : null;
  }

  public async getAll(): Promise<PaymentLedgerEntity[]> {
    const sql = await this.database();
    if (!sql) return this.localEngine().getAll();
    const rows = await sql`SELECT * FROM payment_ledger ORDER BY updated_at DESC`;
    return rows.map(mapLedger);
  }

  public async count(): Promise<number> {
    const sql = await this.database();
    if (!sql) return this.localEngine().count();
    const rows = await sql`SELECT COUNT(*)::int AS count FROM payment_ledger`;
    return Number(rows[0]?.count || 0);
  }
}
