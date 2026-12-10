import { getNeonSql } from '../NeonDatabase';
import type { PstpAuditLogEntity } from '../types';

type Sql = ReturnType<typeof getNeonSql>;
type QueryResult = Awaited<ReturnType<Sql>>;
type JsonRow = { data: unknown };

export class NeonPstpAuditRepository {
  private readonly sql: Sql;

  constructor(sql: Sql = getNeonSql()) {
    this.sql = sql;
  }

  private toRows<T>(result: QueryResult): T[] {
    if (Array.isArray(result)) return result as T[];
    if (result && typeof result === 'object' && 'rows' in result && Array.isArray(result.rows)) {
      return result.rows as T[];
    }
    throw new Error('PSTP_AUDIT_NEON_QUERY_RESULT_INVALID');
  }

  private decode(row: JsonRow | undefined): PstpAuditLogEntity | null {
    if (!row) return null;
    if (typeof row.data === 'string') {
      try {
        return JSON.parse(row.data) as PstpAuditLogEntity;
      } catch {
        throw new Error('PSTP_AUDIT_NEON_ROW_INVALID');
      }
    }
    if (row.data && typeof row.data === 'object') return row.data as PstpAuditLogEntity;
    throw new Error('PSTP_AUDIT_NEON_ROW_INVALID');
  }

  public async assertSchemaReady(): Promise<void> {
    const rows = this.toRows<{ audit: string | null }>(await this.sql`
      SELECT to_regclass('public.pstp_audit_logs') AS audit
    `);
    if (!rows[0]?.audit) throw new Error('PSTP_AUDIT_NEON_SCHEMA_NOT_READY');
  }

  /** Append-only insert. Database trigger rejects UPDATE and DELETE. */
  public async appendLog(entry: PstpAuditLogEntity): Promise<PstpAuditLogEntity> {
    const rows = this.toRows<JsonRow>(await this.sql`
      INSERT INTO pstp_audit_logs (id, order_id, payment_id, occurred_at, data)
      VALUES (
        ${entry.id},
        ${entry.orderId ?? null},
        ${entry.paymentId ?? null},
        ${entry.timestamp},
        ${JSON.stringify(entry)}::jsonb
      )
      RETURNING data
    `);
    const saved = this.decode(rows[0]);
    if (!saved) throw new Error('PSTP_AUDIT_NEON_INSERT_RETURNED_NO_ROW');
    return saved;
  }

  public async getAll(limit = 200): Promise<PstpAuditLogEntity[]> {
    const safeLimit = Math.min(500, Math.max(1, Math.trunc(limit)));
    const rows = this.toRows<JsonRow>(await this.sql`
      SELECT data FROM pstp_audit_logs ORDER BY occurred_at DESC, id DESC LIMIT ${safeLimit}
    `);
    return rows.map((row) => this.decode(row)).filter((row): row is PstpAuditLogEntity => row !== null);
  }

  public async findByOrderId(orderId: string, limit = 200): Promise<PstpAuditLogEntity[]> {
    const key = orderId.trim();
    if (!key) return [];
    const safeLimit = Math.min(500, Math.max(1, Math.trunc(limit)));
    const rows = this.toRows<JsonRow>(await this.sql`
      SELECT data FROM pstp_audit_logs
      WHERE order_id = ${key}
      ORDER BY occurred_at DESC, id DESC
      LIMIT ${safeLimit}
    `);
    return rows.map((row) => this.decode(row)).filter((row): row is PstpAuditLogEntity => row !== null);
  }
}
