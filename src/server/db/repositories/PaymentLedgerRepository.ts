import { StorageEngine } from '../StorageEngine';
import { PaymentLedgerEntity } from '../types';
import { getNeonSql, neonDatabaseEnabled } from '../NeonDatabase';

type Sql = ReturnType<typeof getNeonSql>;

function mapRow(row: any): PaymentLedgerEntity {
  return {
    paymentId: String(row.payment_id),
    orderId: row.order_id ? String(row.order_id) : undefined,
    buyerUsername: row.buyer_username ? String(row.buyer_username) : undefined,
    sellerName: row.seller_name ? String(row.seller_name) : undefined,
    amountPi: row.amount_pi == null ? undefined : Number(row.amount_pi),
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

export class PaymentLedgerRepository {
  private readonly engine: StorageEngine<PaymentLedgerEntity> | null;
  private readonly sql: Sql | null;
  private schemaReady: Promise<void> | null = null;

  constructor(sql?: Sql) {
    if (sql) {
      this.sql = sql;
      this.engine = null;
    } else if (neonDatabaseEnabled()) {
      this.sql = getNeonSql();
      this.engine = null;
    } else if (process.env.NODE_ENV === 'production') {
      throw new Error('PAYMENT_LEDGER_NEON_DATABASE_REQUIRED');
    } else {
      this.sql = null;
      this.engine = new StorageEngine<PaymentLedgerEntity>('payment_ledger', 'paymentId');
    }
  }

  private async ensureSchema(): Promise<void> {
    if (!this.sql) return;
    if (!this.schemaReady) {
      this.schemaReady = this.sql`
        SELECT to_regclass('public.payment_ledger') AS ledger
      `.then((rows: any[]) => {
        if (!rows[0]?.ledger) throw new Error('PAYMENT_LEDGER_SCHEMA_NOT_READY');
      }).catch((error: unknown) => {
        this.schemaReady = null;
        throw error;
      });
    }
    await this.schemaReady;
  }

  private async findSql(paymentId: string): Promise<PaymentLedgerEntity | null> {
    await this.ensureSchema();
    const rows = await this.sql!`SELECT * FROM payment_ledger WHERE payment_id = ${paymentId} LIMIT 1`;
    return rows[0] ? mapRow(rows[0]) : null;
  }

  public async recordApproval(paymentId: string, metadata?: Record<string, any>): Promise<PaymentLedgerEntity> {
    if (!this.sql) {
      const existing = this.engine!.get(paymentId);
      const now = Date.now();
      const isoDate = new Date(now).toISOString();
      const record: PaymentLedgerEntity = {
        paymentId, orderId: metadata?.orderId || existing?.orderId,
        buyerUsername: metadata?.buyerUsername || existing?.buyerUsername,
        sellerName: metadata?.sellerName || existing?.sellerName,
        amountPi: metadata?.amountPi ?? existing?.amountPi, txid: existing?.txid,
        status: 'APPROVED', approvalStatus: 'APPROVED',
        completionStatus: existing?.completionStatus || 'PENDING',
        idempotencyKey: metadata?.idempotencyKey || existing?.idempotencyKey,
        timestamp: now, createdAt: existing?.createdAt || isoDate, updatedAt: isoDate,
        metadata: { ...(existing?.metadata || {}), ...(metadata || {}) }
      };
      this.engine!.set(paymentId, record);
      return record;
    }
    await this.ensureSchema();
    const existing = await this.findSql(paymentId);
    if (existing?.status === 'COMPLETED') return existing;
    const rows = await this.sql`
      INSERT INTO payment_ledger
        (payment_id, order_id, buyer_username, seller_name, amount_pi, txid, status,
         approval_status, completion_status, idempotency_key, timestamp_ms, metadata)
      VALUES
        (${paymentId}, ${metadata?.orderId || existing?.orderId || null},
         ${metadata?.buyerUsername || existing?.buyerUsername || null},
         ${metadata?.sellerName || existing?.sellerName || null},
         ${metadata?.amountPi ?? existing?.amountPi ?? null}, ${existing?.txid || null},
         'APPROVED', 'APPROVED', ${existing?.completionStatus || 'PENDING'},
         ${metadata?.idempotencyKey || existing?.idempotencyKey || null},
         ${Date.now()}, ${JSON.stringify({ ...(existing?.metadata || {}), ...(metadata || {}) })}::jsonb)
      ON CONFLICT (payment_id) DO UPDATE SET
        order_id = COALESCE(EXCLUDED.order_id, payment_ledger.order_id),
        buyer_username = COALESCE(EXCLUDED.buyer_username, payment_ledger.buyer_username),
        seller_name = COALESCE(EXCLUDED.seller_name, payment_ledger.seller_name),
        amount_pi = COALESCE(EXCLUDED.amount_pi, payment_ledger.amount_pi),
        approval_status = 'APPROVED',
        status = CASE WHEN payment_ledger.status = 'COMPLETED' THEN 'COMPLETED' ELSE 'APPROVED' END,
        completion_status = CASE WHEN payment_ledger.status = 'COMPLETED' THEN 'COMPLETED' ELSE 'PENDING' END,
        metadata = payment_ledger.metadata || EXCLUDED.metadata,
        updated_at = now(),
        timestamp_ms = EXCLUDED.timestamp_ms
      RETURNING *
    `;
    if (!rows[0]) throw new Error('PAYMENT_LEDGER_APPROVAL_WRITE_FAILED');
    return mapRow(rows[0]);
  }

  public async recordCompletion(paymentId: string, txid: string, metadata?: Record<string, any>): Promise<PaymentLedgerEntity> {
    const cleanTxid = String(txid || '').trim();
    if (!paymentId.trim() || !cleanTxid) throw new Error('PAYMENT_ID_AND_TXID_REQUIRED');
    if (!this.sql) {
      const existing = this.engine!.get(paymentId);
      if (existing?.status === 'COMPLETED' && existing.txid !== cleanTxid) throw new Error('PAYMENT_COMPLETION_TXID_CONFLICT');
      const duplicate = this.engine!.find((p) => p.txid === cleanTxid && p.paymentId !== paymentId);
      if (duplicate) throw new Error('PI_TRANSACTION_ALREADY_USED');
      const now = Date.now();
      const isoDate = new Date(now).toISOString();
      const record: PaymentLedgerEntity = {
        paymentId, orderId: metadata?.orderId || existing?.orderId,
        buyerUsername: metadata?.buyerUsername || existing?.buyerUsername,
        sellerName: metadata?.sellerName || existing?.sellerName,
        amountPi: metadata?.amountPi ?? existing?.amountPi, txid: cleanTxid,
        status: 'COMPLETED', approvalStatus: 'APPROVED', completionStatus: 'COMPLETED',
        verifiedAt: isoDate, idempotencyKey: metadata?.idempotencyKey || existing?.idempotencyKey,
        timestamp: now, createdAt: existing?.createdAt || isoDate, updatedAt: isoDate,
        metadata: { ...(existing?.metadata || {}), ...(metadata || {}) }
      };
      this.engine!.set(paymentId, record);
      return record;
    }
    await this.ensureSchema();
    try {
      const rows = await this.sql`
        INSERT INTO payment_ledger
          (payment_id, order_id, buyer_username, seller_name, amount_pi, txid, status,
           approval_status, completion_status, idempotency_key, verified_at, timestamp_ms, metadata)
        VALUES
          (${paymentId}, ${metadata?.orderId || null}, ${metadata?.buyerUsername || null},
           ${metadata?.sellerName || null}, ${metadata?.amountPi ?? null}, ${cleanTxid},
           'COMPLETED', 'APPROVED', 'COMPLETED', ${metadata?.idempotencyKey || null},
           now(), ${Date.now()}, ${JSON.stringify(metadata || {})}::jsonb)
        ON CONFLICT (payment_id) DO UPDATE SET
          order_id = COALESCE(EXCLUDED.order_id, payment_ledger.order_id),
          buyer_username = COALESCE(EXCLUDED.buyer_username, payment_ledger.buyer_username),
          seller_name = COALESCE(EXCLUDED.seller_name, payment_ledger.seller_name),
          amount_pi = COALESCE(EXCLUDED.amount_pi, payment_ledger.amount_pi),
          status = 'COMPLETED', approval_status = 'APPROVED',
          completion_status = 'COMPLETED', txid = EXCLUDED.txid,
          verified_at = COALESCE(payment_ledger.verified_at, now()),
          metadata = payment_ledger.metadata || EXCLUDED.metadata,
          timestamp_ms = EXCLUDED.timestamp_ms, updated_at = now()
        WHERE payment_ledger.status <> 'COMPLETED'
           OR payment_ledger.txid = EXCLUDED.txid
        RETURNING *
      `;
      if (!rows[0]) throw new Error('PAYMENT_COMPLETION_TXID_CONFLICT');
      return mapRow(rows[0]);
    } catch (error: any) {
      if (error?.code === '23505') throw new Error('PI_TRANSACTION_ALREADY_USED');
      throw error;
    }
  }

  public async recordCancellation(paymentId: string, reason?: string): Promise<PaymentLedgerEntity | null> {
    if (!this.sql) {
      const existing = this.engine!.get(paymentId);
      if (!existing) return null;
      const updated = { ...existing, status: 'CANCELLED' as const, updatedAt: new Date().toISOString(),
        metadata: { ...(existing.metadata || {}), cancelReason: reason || 'Cancelled by user/system' } };
      this.engine!.set(paymentId, updated);
      return updated;
    }
    await this.ensureSchema();
    const rows = await this.sql`
      UPDATE payment_ledger SET status = 'CANCELLED', updated_at = now(),
        metadata = metadata || ${JSON.stringify({ cancelReason: reason || 'Cancelled by user/system' })}::jsonb
      WHERE payment_id = ${paymentId} AND status <> 'COMPLETED'
      RETURNING *
    `;
    return rows[0] ? mapRow(rows[0]) : null;
  }

  public async findByPaymentId(paymentId: string): Promise<PaymentLedgerEntity | null> {
    return this.sql ? this.findSql(paymentId) : this.engine!.get(paymentId);
  }

  public async findByTxid(txid: string): Promise<PaymentLedgerEntity | null> {
    if (!this.sql) return this.engine!.find((p) => p.txid === txid);
    await this.ensureSchema();
    const rows = await this.sql`SELECT * FROM payment_ledger WHERE txid = ${txid} LIMIT 1`;
    return rows[0] ? mapRow(rows[0]) : null;
  }

  public async findByOrderId(orderId: string): Promise<PaymentLedgerEntity | null> {
    if (!this.sql) return this.engine!.find((p) => p.orderId === orderId);
    await this.ensureSchema();
    const rows = await this.sql`SELECT * FROM payment_ledger WHERE order_id = ${orderId} LIMIT 1`;
    return rows[0] ? mapRow(rows[0]) : null;
  }

  public async getAll(): Promise<PaymentLedgerEntity[]> {
    if (!this.sql) return this.engine!.getAll();
    await this.ensureSchema();
    const rows = await this.sql`SELECT * FROM payment_ledger ORDER BY created_at DESC`;
    return (rows as any[]).map(mapRow);
  }

  public async count(): Promise<number> {
    if (!this.sql) return this.engine!.count();
    await this.ensureSchema();
    const rows = await this.sql`SELECT count(*)::int AS count FROM payment_ledger`;
    return Number((rows as any[])[0]?.count || 0);
  }
}
