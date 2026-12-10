import { getNeonSql } from '../NeonDatabase';
import type { DisputeComment, PstpAuditLogEntity, PstpDisputeEntity } from '../types';

type Sql = ReturnType<typeof getNeonSql>;
type QueryResult = Awaited<ReturnType<Sql>>;
type JsonRow = { data: unknown };

export class NeonPstpWorkflowRepository {
  private readonly sql: Sql;

  constructor(sql: Sql = getNeonSql()) {
    this.sql = sql;
  }

  private toRows<T>(result: QueryResult): T[] {
    if (Array.isArray(result)) return result as T[];
    if (result && typeof result === 'object' && 'rows' in result && Array.isArray(result.rows)) {
      return result.rows as T[];
    }
    throw new Error('PSTP_WORKFLOW_NEON_QUERY_RESULT_INVALID');
  }

  private decode(row: JsonRow | undefined): PstpDisputeEntity | null {
    if (!row) return null;
    if (typeof row.data === 'string') {
      try {
        return JSON.parse(row.data) as PstpDisputeEntity;
      } catch {
        throw new Error('PSTP_WORKFLOW_NEON_ROW_INVALID');
      }
    }
    if (row.data && typeof row.data === 'object') return row.data as PstpDisputeEntity;
    throw new Error('PSTP_WORKFLOW_NEON_ROW_INVALID');
  }

  /**
   * Atomically finalizes a reserved idempotency key together with the dispute
   * and audit inserts. A failure in any CTE rolls back the entire statement,
   * preventing a successful dispute with a permanently PENDING retry key.
   */
  public async createDisputeWithAuditAndIdempotency(
    dispute: PstpDisputeEntity,
    audit: PstpAuditLogEntity,
    idempotency: { key: string; operationFingerprint: string; requestHash: string; leaseToken: string },
    response: unknown
  ): Promise<PstpDisputeEntity> {
    const key = idempotency.key.trim();
    if (!key || !idempotency.operationFingerprint || !idempotency.requestHash || !idempotency.leaseToken) {
      throw new Error('PSTP_IDEMPOTENCY_INPUT_INVALID');
    }
    const rows = this.toRows<JsonRow>(await this.sql`
      WITH resolved_idempotency AS (
        UPDATE pstp_idempotency_records
        SET status = 'RESOLVED',
            response = ${JSON.stringify(response)}::jsonb,
            updated_at = now()
        WHERE idempotency_key = ${key}
          AND operation_fingerprint = ${idempotency.operationFingerprint}
          AND request_hash = ${idempotency.requestHash}
          AND lease_token = ${idempotency.leaseToken}
          AND status = 'PENDING'
          AND lease_expires_at > now()
          AND expires_at > now()
        RETURNING idempotency_key
      ),
      inserted_dispute AS (
        INSERT INTO pstp_disputes
          (id, order_id, buyer_username, seller_username, status, created_at, updated_at, data)
        SELECT
          ${dispute.id}, ${dispute.orderId}, ${dispute.buyerUsername}, ${dispute.sellerUsername},
          ${dispute.status}, ${dispute.createdAt}, ${dispute.updatedAt}, ${JSON.stringify(dispute)}::jsonb
        FROM resolved_idempotency
        RETURNING data
      ),
      inserted_audit AS (
        INSERT INTO pstp_audit_logs (id, order_id, payment_id, occurred_at, data)
        SELECT
          ${audit.id}, ${audit.orderId ?? null}, ${audit.paymentId ?? null},
          ${audit.timestamp}, ${JSON.stringify(audit)}::jsonb
        FROM inserted_dispute
        RETURNING id
      )
      SELECT inserted_dispute.data
      FROM inserted_dispute CROSS JOIN inserted_audit
    `);
    const saved = this.decode(rows[0]);
    if (!saved) throw new Error('PSTP_IDEMPOTENCY_RESERVATION_NOT_FINALIZED');
    return saved;
  }

  /**
   * Inserts the dispute and its audit event in one PostgreSQL statement.
   * If either insert fails, PostgreSQL rolls back the whole statement.
   */
  public async createDisputeWithAudit(
    dispute: PstpDisputeEntity,
    audit: PstpAuditLogEntity
  ): Promise<PstpDisputeEntity> {
    const rows = this.toRows<JsonRow>(await this.sql`
      WITH inserted_dispute AS (
        INSERT INTO pstp_disputes
          (id, order_id, buyer_username, seller_username, status, created_at, updated_at, data)
        VALUES (
          ${dispute.id}, ${dispute.orderId}, ${dispute.buyerUsername}, ${dispute.sellerUsername},
          ${dispute.status}, ${dispute.createdAt}, ${dispute.updatedAt}, ${JSON.stringify(dispute)}::jsonb
        )
        RETURNING data
      ),
      inserted_audit AS (
        INSERT INTO pstp_audit_logs (id, order_id, payment_id, occurred_at, data)
        SELECT
          ${audit.id}, ${audit.orderId ?? null}, ${audit.paymentId ?? null},
          ${audit.timestamp}, ${JSON.stringify(audit)}::jsonb
        FROM inserted_dispute
        RETURNING id
      )
      SELECT inserted_dispute.data
      FROM inserted_dispute CROSS JOIN inserted_audit
    `);
    const saved = this.decode(rows[0]);
    if (!saved) throw new Error('PSTP_WORKFLOW_NEON_CREATE_RETURNED_NO_ROW');
    return saved;
  }

  /**
   * Appends a comment, updates the dispute status, and inserts the matching
   * audit event in one PostgreSQL statement.
   */
  public async addCommentWithAudit(
    disputeId: string,
    comment: DisputeComment,
    audit: PstpAuditLogEntity
  ): Promise<PstpDisputeEntity | null> {
    const key = disputeId.trim();
    if (!key || !comment.text.trim()) return null;
    const rows = this.toRows<JsonRow>(await this.sql`
      WITH updated_dispute AS (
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
        RETURNING data, order_id
      ),
      inserted_audit AS (
        INSERT INTO pstp_audit_logs (id, order_id, payment_id, occurred_at, data)
        SELECT
          ${audit.id}, COALESCE(${audit.orderId ?? null}, updated_dispute.order_id),
          ${audit.paymentId ?? null}, ${audit.timestamp}, ${JSON.stringify(audit)}::jsonb
        FROM updated_dispute
        RETURNING id
      )
      SELECT updated_dispute.data
      FROM updated_dispute CROSS JOIN inserted_audit
    `);
    return this.decode(rows[0]);
  }
}
