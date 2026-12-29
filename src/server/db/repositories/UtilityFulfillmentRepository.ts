import { getNeonSql, neonDatabaseEnabled } from '../NeonDatabase';
import type { UtilityFulfillmentEntity } from '../types';

type SqlProvider = () => any;
type EnabledProvider = () => boolean;

function mapUtilityRow(row: any): UtilityFulfillmentEntity {
  const metadata = typeof row.metadata === 'string' ? JSON.parse(row.metadata || '{}') : (row.metadata || {});
  return {
    id: String(row.id), key: String(row.key), transactionId: row.transaction_id ?? '',
    paymentId: row.payment_id ?? '', txid: row.txid ?? '', status: row.status,
    message: row.message ?? '', category: row.category ?? '', providerId: row.provider_id ?? '',
    accountNumber: row.account_number ?? '', fiatAmount: Number(row.fiat_amount ?? 0),
    piAmount: Number(row.pi_amount ?? 0), packageName: row.package_name ?? '',
    timestamp: new Date(row.timestamp).toISOString(), providerReference: row.provider_reference ?? undefined,
    metadata
  };
}

/** Neon-backed utility fulfillment. No ephemeral local-file fallback is permitted. */
export class UtilityFulfillmentRepository {
  constructor(
    private readonly sqlProvider: SqlProvider = getNeonSql,
    private readonly enabledProvider: EnabledProvider = neonDatabaseEnabled
  ) {}

  private sql() {
    if (!this.enabledProvider()) throw new Error('UTILITY_FULFILLMENT_STORAGE_UNAVAILABLE');
    return this.sqlProvider();
  }

  public async recordTransaction(key: string, tx: Omit<UtilityFulfillmentEntity, 'id' | 'key'> & { id?: string }): Promise<UtilityFulfillmentEntity> {
    const now = new Date().toISOString();
    const record: UtilityFulfillmentEntity = {
      id: tx.id || `UTIL-REC-${Date.now()}`, key, transactionId: tx.transactionId,
      paymentId: tx.paymentId, txid: tx.txid, status: tx.status, message: tx.message,
      category: tx.category, providerId: tx.providerId, accountNumber: tx.accountNumber,
      fiatAmount: tx.fiatAmount, piAmount: tx.piAmount, packageName: tx.packageName,
      timestamp: tx.timestamp || now, providerReference: tx.providerReference, metadata: tx.metadata
    };
    const rows = await this.sql()`INSERT INTO public.utility_fulfillments
      (key,id,transaction_id,payment_id,txid,status,message,category,provider_id,account_number,
       fiat_amount,pi_amount,package_name,timestamp,provider_reference,metadata,created_at,updated_at)
      VALUES (${record.key},${record.id},${record.transactionId},${record.paymentId},${record.txid},
       ${record.status},${record.message},${record.category},${record.providerId},${record.accountNumber},
       ${record.fiatAmount},${record.piAmount},${record.packageName},${record.timestamp},
       ${record.providerReference ?? null},${JSON.stringify(record.metadata || {})}::jsonb,${now},${now})
      ON CONFLICT (key) DO UPDATE SET
       transaction_id=EXCLUDED.transaction_id, payment_id=EXCLUDED.payment_id, txid=EXCLUDED.txid,
       status=EXCLUDED.status, message=EXCLUDED.message, category=EXCLUDED.category, provider_id=EXCLUDED.provider_id,
       account_number=EXCLUDED.account_number, fiat_amount=EXCLUDED.fiat_amount, pi_amount=EXCLUDED.pi_amount,
       package_name=EXCLUDED.package_name, timestamp=EXCLUDED.timestamp,
       provider_reference=EXCLUDED.provider_reference,
       metadata=public.utility_fulfillments.metadata || EXCLUDED.metadata, updated_at=EXCLUDED.updated_at
      WHERE (public.utility_fulfillments.payment_id IS NULL OR EXCLUDED.payment_id IS NULL OR public.utility_fulfillments.payment_id=EXCLUDED.payment_id)
        AND (public.utility_fulfillments.txid IS NULL OR EXCLUDED.txid IS NULL OR public.utility_fulfillments.txid=EXCLUDED.txid)
      RETURNING *`;
    if (!Array.isArray(rows) || rows.length !== 1) throw new Error('UTILITY_FULFILLMENT_IDENTITY_CONFLICT');
    return mapUtilityRow(rows[0]);
  }

  public async findByKey(key: string): Promise<UtilityFulfillmentEntity | null> {
    const rows = await this.sql()`SELECT * FROM public.utility_fulfillments WHERE key=${key} LIMIT 1`;
    return Array.isArray(rows) && rows.length ? mapUtilityRow(rows[0]) : null;
  }
  /** Resolve a provider callback's request_id to the durable payment-keyed record. */
  public async findByProviderRequestId(requestId: string): Promise<UtilityFulfillmentEntity | null> {
    const normalizedRequestId = String(requestId || '').trim();
    if (!normalizedRequestId) return null;
    const rows = await this.sql()`SELECT * FROM public.utility_fulfillments
      WHERE metadata->>'requestId' = ${normalizedRequestId}
      ORDER BY updated_at DESC LIMIT 1`;
    return Array.isArray(rows) && rows.length ? mapUtilityRow(rows[0]) : null;
  }
  public async findByPaymentId(paymentId: string): Promise<UtilityFulfillmentEntity | null> {
    const rows = await this.sql()`SELECT * FROM public.utility_fulfillments WHERE payment_id=${paymentId.trim()} LIMIT 1`;
    return Array.isArray(rows) && rows.length ? mapUtilityRow(rows[0]) : null;
  }
  public async getAll(): Promise<UtilityFulfillmentEntity[]> {
    const rows = await this.sql()`SELECT * FROM public.utility_fulfillments ORDER BY updated_at DESC`;
    return (rows as any[]).map(mapUtilityRow);
  }
  public async count(): Promise<number> {
    const rows = await this.sql()`SELECT COUNT(*)::bigint AS total FROM public.utility_fulfillments`;
    return Number((rows as any[])?.[0]?.total || 0);
  }
}
