import { getNeonSql } from '../NeonDatabase';
import type { DisputeComment, PstpDisputeEntity } from '../types';

type Sql = ReturnType<typeof getNeonSql>;
type QueryResult = Awaited<ReturnType<Sql>>;
type JsonRow = { data: unknown };

export class NeonPstpDisputeRepository {
  private readonly sql: Sql;

  constructor(sql: Sql = getNeonSql()) {
    this.sql = sql;
  }

  private toRows<T>(result: QueryResult): T[] {
    if (Array.isArray(result)) return result as T[];
    if (result && typeof result === 'object' && 'rows' in result && Array.isArray(result.rows)) {
      return result.rows as T[];
    }
    throw new Error('PSTP_DISPUTE_NEON_QUERY_RESULT_INVALID');
  }

  private decode(row: JsonRow | undefined): PstpDisputeEntity | null {
    if (!row) return null;
    if (typeof row.data === 'string') {
      try {
        return JSON.parse(row.data) as PstpDisputeEntity;
      } catch {
        throw new Error('PSTP_DISPUTE_NEON_ROW_INVALID');
      }
    }
    if (row.data && typeof row.data === 'object') return row.data as PstpDisputeEntity;
    throw new Error('PSTP_DISPUTE_NEON_ROW_INVALID');
  }

  public async assertSchemaReady(): Promise<void> {
    const rows = this.toRows<{ disputes: string | null }>(await this.sql`
      SELECT to_regclass('public.pstp_disputes') AS disputes
    `);
    if (!rows[0]?.disputes) throw new Error('PSTP_DISPUTE_NEON_SCHEMA_NOT_READY');
  }

  public async createDispute(dispute: PstpDisputeEntity): Promise<PstpDisputeEntity> {
    const rows = this.toRows<JsonRow>(await this.sql`
      INSERT INTO pstp_disputes (id, order_id, buyer_username, seller_username, status, created_at, updated_at, data)
      VALUES (
        ${dispute.id},
        ${dispute.orderId},
        ${dispute.buyerUsername},
        ${dispute.sellerUsername},
        ${dispute.status},
        ${dispute.createdAt},
        ${dispute.updatedAt},
        ${JSON.stringify(dispute)}::jsonb
      )
      RETURNING data
    `);
    const saved = this.decode(rows[0]);
    if (!saved) throw new Error('PSTP_DISPUTE_NEON_INSERT_RETURNED_NO_ROW');
    return saved;
  }

  public async findById(id: string): Promise<PstpDisputeEntity | null> {
    const key = id.trim();
    if (!key) return null;
    const rows = this.toRows<JsonRow>(await this.sql`
      SELECT data FROM pstp_disputes WHERE id = ${key} LIMIT 1
    `);
    return this.decode(rows[0]);
  }

  public async findByOrderId(orderId: string): Promise<PstpDisputeEntity[]> {
    const key = orderId.trim();
    if (!key) return [];
    const rows = this.toRows<JsonRow>(await this.sql`
      SELECT data FROM pstp_disputes WHERE order_id = ${key}
      ORDER BY created_at DESC, id DESC
    `);
    return rows.map((row) => this.decode(row)).filter((row): row is PstpDisputeEntity => row !== null);
  }

  public async getAll(limit = 200): Promise<PstpDisputeEntity[]> {
    const safeLimit = Math.min(500, Math.max(1, Math.trunc(limit)));
    const rows = this.toRows<JsonRow>(await this.sql`
      SELECT data FROM pstp_disputes ORDER BY created_at DESC, id DESC LIMIT ${safeLimit}
    `);
    return rows.map((row) => this.decode(row)).filter((row): row is PstpDisputeEntity => row !== null);
  }

  /** Atomic JSONB append; the status update is performed in the same SQL statement. */
  public async addComment(disputeId: string, comment: DisputeComment): Promise<PstpDisputeEntity | null> {
    const key = disputeId.trim();
    if (!key || !comment.text.trim()) return null;
    const rows = this.toRows<JsonRow>(await this.sql`
      UPDATE pstp_disputes
      SET data = jsonb_set(
            jsonb_set(
              jsonb_set(
                data,
                '{comments}',
                COALESCE(data->'comments', '[]'::jsonb) || ${JSON.stringify([comment])}::jsonb
              ),
              '{status}',
              to_jsonb(CASE
                WHEN ${comment.role} = 'seller' AND status = 'open' THEN 'seller_responded'
                ELSE status
              END),
              true
            ),
            '{updatedAt}',
            to_jsonb(${comment.timestamp}),
            true
          ),
          status = CASE
            WHEN ${comment.role} = 'seller' AND status = 'open' THEN 'seller_responded'
            ELSE status
          END,
          updated_at = ${comment.timestamp}
      WHERE id = ${key}
      RETURNING data
    `);
    return this.decode(rows[0]);
  }
}
