import { randomUUID } from 'crypto';
import { getNeonSql } from '../NeonDatabase';

type Sql = ReturnType<typeof getNeonSql>;
type QueryResult = Awaited<ReturnType<Sql>>;

export interface NeonIdempotencyReservation<T = unknown> {
  status: 'RESERVED' | 'RESOLVED' | 'IN_PROGRESS' | 'CONFLICT';
  leaseToken?: string;
  cachedResult?: T;
  message?: string;
}

interface IdempotencyRow {
  operation_fingerprint: string;
  request_hash: string;
  status: 'PENDING' | 'RESOLVED';
  response: unknown;
  lease_token: string;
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
   * Atomically reserves a key. A PENDING reservation can be reclaimed only
   * after its short lease expires; a fresh lease token fences off the old
   * worker so it cannot later commit after ownership has changed.
   */
  public async reserve<T = unknown>(
    key: string,
    operationFingerprint: string,
    requestHash: string,
    ttlMs: number = 86400000,
    leaseMs: number = 120000
  ): Promise<NeonIdempotencyReservation<T>> {
    const normalizedKey = key.trim();
    if (!normalizedKey || normalizedKey.length > 200 || !operationFingerprint || !requestHash) {
      throw new Error('PSTP_IDEMPOTENCY_INPUT_INVALID');
    }
    if (!Number.isFinite(ttlMs) || ttlMs <= 0 || !Number.isFinite(leaseMs) || leaseMs <= 0 || leaseMs > ttlMs) {
      throw new Error('PSTP_IDEMPOTENCY_TTL_INVALID');
    }

    const leaseToken = randomUUID();
    const expiresAt = new Date(Date.now() + ttlMs).toISOString();
    const leaseExpiresAt = new Date(Date.now() + leaseMs).toISOString();
    const reserved = this.rows<IdempotencyRow>(await this.sql`
      INSERT INTO pstp_idempotency_records
        (idempotency_key, operation_fingerprint, request_hash, status, lease_token, lease_expires_at, response, created_at, updated_at, expires_at)
      VALUES
        (${normalizedKey}, ${operationFingerprint}, ${requestHash}, 'PENDING', ${leaseToken}, ${leaseExpiresAt}, NULL, now(), now(), ${expiresAt})
      ON CONFLICT (idempotency_key) DO UPDATE SET
        operation_fingerprint = EXCLUDED.operation_fingerprint,
        request_hash = EXCLUDED.request_hash,
        status = 'PENDING',
        lease_token = EXCLUDED.lease_token,
        lease_expires_at = EXCLUDED.lease_expires_at,
        response = NULL,
        created_at = now(),
        updated_at = now(),
        expires_at = EXCLUDED.expires_at
      WHERE pstp_idempotency_records.expires_at <= now()
         OR (pstp_idempotency_records.status = 'PENDING'
             AND pstp_idempotency_records.lease_expires_at <= now())
      RETURNING operation_fingerprint, request_hash, status, response, lease_token
    `);

    if (reserved.length > 0) return { status: 'RESERVED', leaseToken };

    const existing = this.rows<IdempotencyRow>(await this.sql`
      SELECT operation_fingerprint, request_hash, status, response, lease_token
      FROM pstp_idempotency_records
      WHERE idempotency_key = ${normalizedKey}
        AND expires_at > now()
      LIMIT 1
    `)[0];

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

  public async resolve(key: string, leaseToken: string, response: unknown): Promise<void> {
    const updated = this.rows<{ idempotency_key: string }>(await this.sql`
      UPDATE pstp_idempotency_records
      SET status = 'RESOLVED',
          response = ${JSON.stringify(response)}::jsonb,
          updated_at = now()
      WHERE idempotency_key = ${key.trim()}
        AND lease_token = ${leaseToken}
        AND status = 'PENDING'
        AND lease_expires_at > now()
      RETURNING idempotency_key
    `);
    if (updated.length !== 1) throw new Error('PSTP_IDEMPOTENCY_RESERVATION_NOT_OWNED');
  }

  public async release(key: string, leaseToken: string): Promise<void> {
    await this.sql`
      DELETE FROM pstp_idempotency_records
      WHERE idempotency_key = ${key.trim()}
        AND lease_token = ${leaseToken}
        AND status = 'PENDING'
    `;
  }
}
