import { Pool } from '@neondatabase/serverless';
import { createHash, randomUUID } from 'node:crypto';
import type {
  EducationInvoice,
  InstitutionProfile,
  StudentIdentity
} from '../../../types/education';

type QueryResult<T = Record<string, unknown>> = { rows: T[] };
type Client = {
  query<T = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<QueryResult<T>>;
  release(): void;
};
type PoolLike = { connect(): Promise<Client>; end(): Promise<void> };

function parseJson<T>(value: unknown): T {
  if (typeof value === 'string') return JSON.parse(value) as T;
  if (value && typeof value === 'object') return value as T;
  throw new Error('EDUCATION_NEON_INVALID_JSON_RECORD');
}

function requiredText(value: unknown, code: string): string {
  const result = String(value ?? '').trim();
  if (!result) throw new Error(code);
  return result;
}

function validAmount(value: unknown, code: string): number {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0) throw new Error(code);
  return amount;
}

/**
 * Canonical Neon persistence for Education institutions, students and invoices.
 * Creates are insert-only: an existing canonical record is never silently
 * overwritten. Every write and its audit event share one PostgreSQL transaction.
 */
export class NeonEducationCoreRepository {
  private readonly poolFactory: (url: string) => PoolLike;

  constructor(poolFactory?: (url: string) => PoolLike) {
    this.poolFactory = poolFactory || ((url) => new Pool({ connectionString: url }) as unknown as PoolLike);
  }

  private async transaction<T>(work: (client: Client) => Promise<T>): Promise<T> {
    const url = String(process.env.DATABASE_URL || '').trim();
    if (!url) throw new Error('NEON_DATABASE_URL_UNAVAILABLE_OR_INVALID');
    const pool = this.poolFactory(url);
    let client: Client | null = null;
    let active = false;
    try {
      // Acquire the connection inside the guarded lifecycle so the pool is
      // closed even when connection establishment itself fails.
      client = await pool.connect();
      await client.query('BEGIN');
      active = true;
      const result = await work(client);
      await client.query('COMMIT');
      active = false;
      return result;
    } catch (error) {
      if (active && client) {
        try { await client.query('ROLLBACK'); } catch { /* retain original error */ }
      }
      throw error;
    } finally {
      try {
        client?.release();
      } finally {
        await pool.end();
      }
    }
  }

  private async audit(client: Client, entityType: string, entityId: string, action: string, actor: string, data: unknown): Promise<void> {
    const id = `EDU-AUDIT-${randomUUID()}`;
    const createdAt = new Date().toISOString();
    const payload = { actorRole: 'EDUCATION_OPERATOR', ...((data && typeof data === 'object') ? data as object : { details: data }) };
    // Keep the existing EducationAuditLog hash serialization contract so
    // historical verifiers can validate records after the Neon migration.
    const canonicalAuditPayload = [id, action, entityType, entityId, actor, createdAt].join('|');
    const hash = createHash('sha256').update(canonicalAuditPayload).digest('hex');
    await client.query(
      `INSERT INTO education_audit_logs
       (id, entity_type, entity_id, action, actor_username, audit_hash, data, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8)`,
      [id, entityType, entityId, action, actor, hash, JSON.stringify({ ...payload, auditHash: hash }), createdAt]
    );
  }

  async createInstitution(record: InstitutionProfile, actorUsername: string): Promise<InstitutionProfile> {
    const actor = requiredText(actorUsername, 'EDUCATION_ACTOR_REQUIRED');
    const id = requiredText(record.id, 'EDUCATION_INSTITUTION_ID_REQUIRED');
    const countryCode = requiredText(record.countryCode, 'EDUCATION_COUNTRY_CODE_REQUIRED').toUpperCase();
    const institutionType = requiredText(record.institutionType, 'EDUCATION_INSTITUTION_TYPE_REQUIRED');
    // Registration input is never an authority decision. New institutions must
    // enter review as PENDING; only a separately authorized compliance workflow
    // may promote them to a verified state.
    const verificationStatus = 'PENDING' as const;
    const persistedRecord: InstitutionProfile = {
      ...record,
      countryCode,
      verificationStatus
    };
    const now = new Date().toISOString();
    return this.transaction(async (client) => {
      await client.query(
        `INSERT INTO education_institutions
         (id, country_code, institution_type, verification_status, data, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6,$6)`,
        [id, countryCode, institutionType, verificationStatus, JSON.stringify(persistedRecord), now]
      );
      await this.audit(client, 'INSTITUTION', id, 'CREATE_INSTITUTION', actor, { countryCode, institutionType, verificationStatus });
      return persistedRecord;
    });
  }

  async createStudent(record: StudentIdentity, actorUsername: string): Promise<StudentIdentity> {
    const actor = requiredText(actorUsername, 'EDUCATION_ACTOR_REQUIRED');
    const id = requiredText(record.id, 'EDUCATION_STUDENT_ID_REQUIRED');
    const institutionId = requiredText(record.currentInstitutionId, 'EDUCATION_INSTITUTION_ID_REQUIRED');
    const status = requiredText(record.status, 'EDUCATION_STUDENT_STATUS_REQUIRED');
    const now = new Date().toISOString();
    return this.transaction(async (client) => {
      const institution = await client.query('SELECT id, verification_status FROM education_institutions WHERE id = $1 FOR KEY SHARE', [institutionId]);
      if (!institution.rows.length) throw new Error('EDUCATION_INSTITUTION_NOT_FOUND');
      if (!['VERIFIED', 'VERIFIED_WITH_LIMITATIONS'].includes(String(institution.rows[0].verification_status).toUpperCase())) {
        throw new Error('EDUCATION_INSTITUTION_NOT_VERIFIED');
      }
      await client.query(
        `INSERT INTO education_students
         (id, institution_id, guardian_id, status, data, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6,$6)`,
        [id, institutionId, record.guardianId || null, status, JSON.stringify(record), now]
      );
      if (record.guardianId) {
        await client.query(
          `INSERT INTO education_guardian_children (student_id, guardian_id, institution_id, data, updated_at)
           VALUES ($1,$2,$3,$4::jsonb,$5)`,
          [id, record.guardianId, institutionId, JSON.stringify({
            guardianId: record.guardianId, studentId: id, fullName: record.fullName,
            institutionId, institutionName: record.currentInstitutionName, tier: record.tier,
            currentLevel: record.currentLevel, academicSession: record.academicSession,
            currentTermOrSemester: record.currentTermOrSemester
          }), now]
        );
      }
      await this.audit(client, 'STUDENT', id, 'CREATE_STUDENT', actor, { institutionId, status });
      return record;
    });
  }

  async createInvoice(record: EducationInvoice, actorUsername: string): Promise<EducationInvoice> {
    const actor = requiredText(actorUsername, 'EDUCATION_ACTOR_REQUIRED');
    const id = requiredText(record.id, 'EDUCATION_INVOICE_ID_REQUIRED');
    const institutionId = requiredText(record.institutionId, 'EDUCATION_INSTITUTION_ID_REQUIRED');
    const studentId = requiredText(record.studentId, 'EDUCATION_STUDENT_ID_REQUIRED');
    if (String(record.currency || '').trim().toUpperCase() !== 'PI') throw new Error('PI_NATIVE_INVOICE_REQUIRED');
    const total = validAmount(record.totalAmount, 'EDUCATION_INVOICE_TOTAL_INVALID');
    const paid = validAmount(record.amountPaid, 'EDUCATION_INVOICE_PAID_INVALID');
    const balance = validAmount(record.outstandingBalance, 'EDUCATION_INVOICE_BALANCE_INVALID');
    if (paid > total + 1e-12 || Math.abs((total - paid) - balance) > 1e-9) {
      throw new Error('EDUCATION_INVOICE_BALANCE_INCONSISTENT');
    }
    if (!Array.isArray(record.items) || !record.items.length) throw new Error('EDUCATION_INVOICE_ITEMS_REQUIRED');
    const now = new Date().toISOString();
    return this.transaction(async (client) => {
      const student = await client.query(
        'SELECT data FROM education_students WHERE id = $1 AND institution_id = $2 FOR KEY SHARE',
        [studentId, institutionId]
      );
      if (!student.rows.length) throw new Error('EDUCATION_STUDENT_INSTITUTION_MISMATCH');
      const studentRecord = parseJson<StudentIdentity>(student.rows[0].data);
      if (record.studentName !== studentRecord.fullName ||
          record.studentMatricOrReg !== studentRecord.institutionStudentId) {
        throw new Error('EDUCATION_INVOICE_STUDENT_IDENTITY_MISMATCH');
      }
      const institution = await client.query('SELECT verification_status, data FROM education_institutions WHERE id = $1 FOR KEY SHARE', [institutionId]);
      if (!institution.rows.length) throw new Error('EDUCATION_INSTITUTION_NOT_FOUND');
      if (!['VERIFIED', 'VERIFIED_WITH_LIMITATIONS'].includes(String(institution.rows[0].verification_status).toUpperCase())) {
        throw new Error('EDUCATION_INSTITUTION_NOT_VERIFIED');
      }
      const institutionRecord = parseJson<InstitutionProfile>(institution.rows[0].data);
      if (record.institutionName !== institutionRecord.name) throw new Error('EDUCATION_INVOICE_INSTITUTION_IDENTITY_MISMATCH');
      await client.query(
        `INSERT INTO education_invoices
         (id, institution_id, student_id, status, currency, total_amount, amount_paid, outstanding_balance, data, created_at, updated_at)
         VALUES ($1,$2,$3,$4,'PI',$5,$6,$7,$8::jsonb,$9,$9)`,
        [id, institutionId, studentId, record.status, total, paid, balance, JSON.stringify(record), now]
      );
      await this.audit(client, 'INVOICE', id, 'CREATE_INVOICE', actor, {
        institutionId, studentId, totalAmount: total, currency: 'PI'
      });
      return record;
    });
  }

  async getInstitutionById(id: string): Promise<InstitutionProfile | null> {
    return this.transaction(async (client) => {
      const result = await client.query('SELECT data FROM education_institutions WHERE id = $1', [id]);
      return result.rows.length ? parseJson<InstitutionProfile>(result.rows[0].data) : null;
    });
  }

  async getStudentById(id: string): Promise<StudentIdentity | null> {
    return this.transaction(async (client) => {
      const result = await client.query('SELECT data FROM education_students WHERE id = $1', [id]);
      return result.rows.length ? parseJson<StudentIdentity>(result.rows[0].data) : null;
    });
  }

  async getInvoiceById(id: string): Promise<EducationInvoice | null> {
    return this.transaction(async (client) => {
      const result = await client.query('SELECT data FROM education_invoices WHERE id = $1', [id]);
      return result.rows.length ? parseJson<EducationInvoice>(result.rows[0].data) : null;
    });
  }
}
