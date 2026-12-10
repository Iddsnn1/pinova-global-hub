import { getNeonSql } from '../NeonDatabase';

type Sql = ReturnType<typeof getNeonSql>;
type QueryResult = Awaited<ReturnType<Sql>>;

export interface NeonIdempotencyReservation<T = unknown> {
  status: 'RESERVED' | 'RESOLVED' | 'IN_PROGRESS' | 'CONFLICT';
  cachedResult?: T;
  message?: string;
}

interface IdempotencyRow {
  operation_fingerprint: string;
  request_hash: string;
  status: 'PENDING' | 'RESOLVED';
  response: unknown;
}

export class NeonIdempotencyRepository {
  private readonly sql: Sql;

  constructor(sql: Sql = getNeonSql()) {
    this.sql = sql;
  }

  private rows<T>(result: QueryResult): T[] {
    if (Array.isArray(result)) return result as T[];
    if (result && typeof result === 'object' && 'rows' in result && Array.isArray(result.rows)) {
      return result.rows as T[];
    }
    throw new Error('PSTP_IDEMPOTENCY_NEON_QUERY_RESULT_INVALID');
  }

  private decodeResponse<T>(value: unknown): T {
    if (typeof value === 'string') {
      try {
        return JSON.parse(value) as T;
      } catch {
        throw new Error('PSTP_IDEMPOTENCY_STORED_RESPONSE_INVALID');
      }
    }
    return value as T;
  }

  /**
   * One INSERT ... ON CONFLICT statement reserves a key across all app
   * instances. An expired row may be atomically replaced; live rows are read
   * back and compared to prevent key reuse with a different operation/payload.
   */
  public async reserve<T = unknown>(
    key: string,
    operationFingerprint: string,
    requestHash: string,
    ttlMs: number = 86400000
  ): Promise<NeonIdempotencyReservation<T>> {
    const normalizedKey = key.trim();
    if (!normalizedKey || normalizedKey.length > 200 || !operationFingerprint || !requestHash) {
      throw new Error('PSTP_IDEMPOTENCY_INPUT_INVALID');
    }
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new Error('PSTP_IDEMPOTENCY_TTL_INVALID');

    const expiresAt = new Date(Date.now() + ttlMs).toISOString();
    const reserved = this.rows<IdempotencyRow>(await this.sql`
      INSERT INTO pstp_idempotency_records
        (idempotency_key, operation_fingerprint, request_hash, status, response, created_at, updated_at, expires_at)
      VALUES
        (${normalizedKey}, ${operationFingerprint}, ${requestHash}, 'PENDING', NULL, now(), now(), ${expiresAt})
      ON CONFLICT (idempotency_key) DO UPDATE SET
        operation_fingerprint = EXCLUDED.operation_fingerprint,
        request_hash = EXCLUDED.request_hash,
        status = 'PENDING',
        response = NULL,
        created_at = now(),
        updated_at = now(),
        expires_at = EXCLUDED.expires_at
      WHERE pstp_idempotency_records.expires_at <= now()
      RETURNING operation_fingerprint, request_hash, status, response
    `);

    if (reserved.length > 0) return { status: 'RESERVED' };

    const existing = this.rows<IdempotencyRow>(await this.sql`
      SELECT operation_fingerprint, request_hash, status, response
      FROM pstp_idempotency_records
      WHERE idempotency_key = ${normalizedKey}
        AND expires_at > now()
      LIMIT 1
    `)[0];

    // A concurrent expiry/cleanup can remove the row between statements.
    // Return IN_PROGRESS so the caller retries with the same key safely.
    if (!existing) return { status: 'IN_PROGRESS', message: 'Reservation changed concurrently; retry with the same key.' };

    if (
      existing.operation_fingerprint !== operationFingerprint ||
      existing.request_hash !== requestHash
    ) {
      return {
        status: 'CONFLICT',
        message: 'Idempotency key reuse detected with different operation parameters or request payload.'
      };
    }

    if (existing.status === 'RESOLVED') {
      return { status: 'RESOLVED', cachedResult: this.decodeResponse<T>(existing.response) };
    }
    return { status: 'IN_PROGRESS', message: 'Operation with this idempotency key is currently executing.' };
  }

  public async resolve(key: string, response: unknown): Promise<void> {
    const updated = this.rows<{ idempotency_key: string }>(await this.sql`
      UPDATE pstp_idempotency_records
      SET status = 'RESOLVED',
          response = ${JSON.stringify(response)}::jsonb,
          updated_at = now()
      WHERE idempotency_key = ${key.trim()}
        AND status = 'PENDING'
      RETURNING idempotency_key
    `);
    if (updated.length !== 1) throw new Error('PSTP_IDEMPOTENCY_RESERVATION_NOT_PENDING');
  }

  public async release(key: string): Promise<void> {
    await this.sql`
      DELETE FROM pstp_idempotency_records
      WHERE idempotency_key = ${key.trim()}
        AND status = 'PENDING'
    `;
  }
}
